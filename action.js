const core = require('@actions/core');
const github = require('@actions/github');
const octokit = require('@octokit/core');
const asana = require('asana');
const yaml = require('js-yaml');
const { Client4 } = require('@mattermost/client');

function buildAsanaClient() {
    const asanaPAT = core.getInput('asana-pat');

    // Use v3 API pattern
    const client = asana.ApiClient.instance;
    const token = client.authentications.token;
    token.accessToken = asanaPAT;

    // Add default headers for v3 API
    client.defaultHeaders['asana-enable'] = 'new-sections,string_ids';

    if (typeof client.callApi === 'function' && !client.callApi.rateLimited) {
        client.callApi = withAsanaRateLimit(client.callApi.bind(client));
    }

    // Return an object that mimics the v1 API structure for backward compatibility
    return {
        tasks: new asana.TasksApi(),
        stories: new asana.StoriesApi(),
        sections: new asana.SectionsApi(),
        users: new asana.UsersApi(),
    };
}

const ASANA_MIN_REQUEST_INTERVAL_MS = 100;
const ASANA_MAX_RETRIES = 5;
const ASANA_DEFAULT_RETRY_AFTER_SECONDS = 10;
const ASANA_MAX_RETRY_AFTER_SECONDS = 60;

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

// Spaces out Asana requests and retries on HTTP 429, waiting for the `Retry-After` header.
// See https://developers.asana.com/docs/rate-limits
function withAsanaRateLimit(callApi, wait = sleep) {
    let nextRequestAt = 0;

    async function rateLimitedCallApi(...args) {
        for (let attempt = 0; ; attempt++) {
            const delay = nextRequestAt - Date.now();
            nextRequestAt = Math.max(Date.now(), nextRequestAt) + ASANA_MIN_REQUEST_INTERVAL_MS;
            if (delay > 0) {
                await wait(delay);
            }

            try {
                return await callApi(...args);
            } catch (error) {
                if (error?.status !== 429 || attempt >= ASANA_MAX_RETRIES) {
                    throw error;
                }
                const retryAfter = Number(error.response?.headers?.['retry-after']);
                const seconds = Math.min(retryAfter > 0 ? retryAfter : ASANA_DEFAULT_RETRY_AFTER_SECONDS, ASANA_MAX_RETRY_AFTER_SECONDS);
                console.info(`Asana rate limit hit, retrying in ${seconds}s (retry ${attempt + 1}/${ASANA_MAX_RETRIES})`);
                nextRequestAt = Math.max(nextRequestAt, Date.now() + seconds * 1000);
            }
        }
    }

    rateLimitedCallApi.rateLimited = true;
    return rateLimitedCallApi;
}

// Without `baseUrl` the client talks to github.com. Pass `github.context.apiUrl`
// to talk to the host that sent the event instead, e.g. dub (GHES).
function buildGithubClient(githubPAT, baseUrl) {
    return new octokit.Octokit({
        auth: githubPAT,
        ...(baseUrl && { baseUrl }),
    });
}

function buildMattermostClient() {
    const mattermostToken = core.getInput('mattermost-token');
    const mattermostUrl = 'https://chat.duckduckgo.com';

    const client = new Client4();
    client.setUrl(mattermostUrl);
    client.setToken(mattermostToken);

    return client;
}

function getArrayFromInput(input) {
    return input
        ? input
              .split(',')
              .map((item) => item.trim())
              .filter((item) => item !== '')
        : [];
}

function formatErrorMessage(error) {
    if (error?.message) {
        return error.message;
    }
    try {
        return JSON.stringify(error);
    } catch {
        return String(error);
    }
}

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseCustomFieldsHash(jsonInput, failureLabel) {
    let parsed;
    try {
        parsed = JSON.parse(jsonInput);
    } catch (error) {
        core.setFailed(`Invalid ${failureLabel} JSON: ${jsonInput}`);
        return null;
    }
    if (!isPlainObject(parsed)) {
        core.setFailed(`${failureLabel} must be a JSON object`);
        return null;
    }
    return parsed;
}

function parseCustomFieldMap(fieldMapInput) {
    const fieldMap = parseCustomFieldsHash(fieldMapInput, 'custom-field-map');
    if (fieldMap === null) {
        return null;
    }
    for (const [pattern, fields] of Object.entries(fieldMap)) {
        if (!isPlainObject(fields)) {
            core.setFailed(`custom-field-map entry for "${pattern}" must be a JSON object`);
            return null;
        }
    }
    return fieldMap;
}

async function isTaskInProject(taskId, projectId) {
    const client = buildAsanaClient();
    try {
        const response = await client.tasks.getTask(taskId, { opt_fields: 'projects.gid' });
        return response?.data?.projects?.some((project) => project.gid === projectId) ?? false;
    } catch (error) {
        console.warn(`Failed to get projects for task ${taskId}:`, error.message);
        return false;
    }
}

// trigger-phrase holds one or more phrases, one per line. Each is matched
// literally; an empty input matches any Asana URL.
function triggerPhrasePattern(input) {
    const phrases = input
        .split('\n')
        .map((phrase) => phrase.trim())
        .filter(Boolean)
        .map((phrase) => phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    return phrases.length ? `(?:${phrases.join('|')})` : '';
}

async function findAsanaTasks() {
    const triggerPhrase = core.getInput('trigger-phrase');
    // pull_request is present on PR / review / review_comment events; on
    // issue_comment events the PR description is on issue.body instead.
    const prBody = github.context.payload.pull_request?.body ?? github.context.payload.issue?.body;
    if (!prBody) {
        console.info('No pull request context available for task discovery');
        return [];
    }
    const regexString = `${triggerPhrasePattern(triggerPhrase)}\\s*https:\\/\\/app.asana.com\\/(\\d+)\\/((\\d+)\\/)?(project\\/)?(?<project>\\d+)(\\/task)?\\/(?<task>\\d+).*?`;
    const specifiedProjectId = core.getInput('asana-project');
    const regex = new RegExp(regexString, 'g');

    console.info('Looking for asana task link in body:\n', prBody, 'regex:\n', regexString);
    const foundTasks = [];
    let parseAsanaUrl;
    while ((parseAsanaUrl = regex.exec(prBody)) !== null) {
        const taskId = parseAsanaUrl.groups.task;
        const projectId = parseAsanaUrl.groups.project;

        if (!taskId) {
            core.error(`Invalid Asana task URL${triggerPhrase ? ` after trigger-phrase ${triggerPhrase}` : ''}`);
            continue;
        }

        // A body may link the same task under two phrases (e.g. Asana: and
        // Task/Issue URL:); report it once so callers don't comment twice.
        if (foundTasks.includes(taskId)) {
            continue;
        }

        if (specifiedProjectId && specifiedProjectId !== projectId) {
            // Use APIs to check if the task is in the specified project (in case of multi-project tasks)
            const isInProject = await isTaskInProject(taskId, specifiedProjectId);
            if (!isInProject) {
                console.info(`Skipping ${taskId} as it is not in project ${specifiedProjectId}`);
                continue;
            }
        }

        foundTasks.push(taskId);
    }
    console.info(`found ${foundTasks.length} tasksIds:`, foundTasks.join(','));
    return foundTasks;
}

async function createStory(client, taskId, text, isPinned, isHtml = false) {
    try {
        const opts = {};
        const body = {
            data: {
                is_pinned: isPinned,
            },
        };

        if (isHtml) {
            body.data.html_text = text;
        } else {
            body.data.text = text;
        }

        return await client.stories.createStoryForTask(body, taskId, opts);
    } catch (error) {
        console.error('rejecting promise', error);
    }
}

async function createTaskWithComment(client, name, description, comment, projectId) {
    try {
        const body = {
            data: {
                name,
                notes: description,
                is_rendered_as_separator: false,
                projects: [projectId],
            },
        };
        const opts = {};

        const result = await client.tasks.createTask(body, opts);
        const taskId = result.data.gid;
        console.log('task created', taskId);
        const story = await createStory(client, taskId, comment, true);
        return { taskId, commentFailed: story == null };
    } catch (error) {
        console.error('rejecting promise', error);
        return null;
    }
}

async function createIssueTask() {
    const client = buildAsanaClient();
    const issue = github.context.payload.issue;
    const asanaProjectId = core.getInput('asana-project', { required: true });

    console.info('creating asana task from issue', issue.title);

    const taskDescription = `Description: ${issue.body}`;
    const taskName = `Github Issue: ${issue.title}`;
    const taskComment = `Link to Issue: ${issue.html_url}`;

    const result = await createTaskWithComment(client, taskName, taskDescription, taskComment, asanaProjectId);
    if (result == null) {
        core.setFailed(`Failed to create Asana task: ${taskName}`);
    } else if (result.commentFailed) {
        core.setFailed(`Failed to post comment on Asana task ${result.taskId}`);
    }
    return result;
}

async function notifyPRApproved() {
    const client = buildAsanaClient();
    const pullRequest = github.context.payload.pull_request;
    const taskComment = `PR: ${pullRequest.html_url} has been approved`;

    const foundTasks = await findAsanaTasks();

    const comments = [];
    const failures = [];
    for (const taskId of foundTasks) {
        const comment = await createStory(client, taskId, taskComment, false);
        if (comment == null) {
            failures.push(taskId);
        }
        comments.push(comment);
    }

    if (failures.length > 0) {
        core.setFailed(`Failed to post PR approved comments to tasks: ${failures.join(', ')}`);
    }
    return comments;
}

// Lists the incomplete tasks already in the section (or the project when no section is given),
// so tasks already there don't cost one request each. Returns an empty set if the listing fails.
async function listIncompleteTaskIds(client, projectId, sectionId) {
    const taskIds = new Set();
    try {
        const opts = { completed_since: 'now', limit: 100 };
        // The client returns a Collection: `data` holds one page, `nextPage()` resolves to { data: null } after the last one.
        let page = sectionId
            ? await client.tasks.getTasksForSection(sectionId, opts)
            : await client.tasks.getTasksForProject(projectId, opts);
        while (page.data) {
            for (const task of page.data) {
                taskIds.add(task.gid);
            }
            page = await page.nextPage();
        }
    } catch (error) {
        console.warn(`Could not list existing tasks, adding all of them: ${formatErrorMessage(error)}`);
        taskIds.clear();
    }
    return taskIds;
}

async function addTaskToAsanaProject() {
    const client = buildAsanaClient();

    const projectId = core.getInput('asana-project', { required: true });
    const sectionId = core.getInput('asana-section');
    const explicitTaskIds = getArrayFromInput(core.getInput('asana-task-id'));
    const taskIds = explicitTaskIds.length > 0 ? explicitTaskIds : await findAsanaTasks();

    if (taskIds.length === 0) {
        core.setFailed(`No valid task IDs provided`);
        return;
    }

    const existingTaskIds = await listIncompleteTaskIds(client, projectId, sectionId);

    const failures = [];
    for (const taskId of taskIds) {
        if (existingTaskIds.has(taskId)) {
            console.info(`Task ${taskId} is already in ${sectionId ? `section ${sectionId}` : `project ${projectId}`}, skipping`);
            continue;
        }
        console.info(`Adding task ${taskId} to project ${projectId}`);
        const result = await addTaskToProject(client, taskId, projectId, sectionId);
        if (!result) {
            failures.push(taskId);
        }
    }

    if (failures.length > 0) {
        core.setFailed(`Failed to add the following tasks to project ${projectId}: ${failures.join(', ')}`);
    }
}

async function updateTaskCustomFieldsAction() {
    const client = buildAsanaClient();

    const taskIds = getArrayFromInput(core.getInput('asana-task-id', { required: true }));
    const customFieldsInput = core.getInput('asana-task-custom-fields', { required: true });

    if (taskIds.length === 0) {
        core.setFailed(`No valid task IDs provided`);
        return;
    }

    const customFields = parseCustomFieldsHash(customFieldsInput, 'custom fields');
    if (customFields === null) {
        return;
    }

    for (let i = 0; i < taskIds.length; i++) {
        const taskId = taskIds[i];
        try {
            await updateTaskCustomFields(client, taskId, customFields);
        } catch (error) {
            console.error(`Error updating custom fields on task ${taskId}:`, JSON.stringify(error));
            const remaining = taskIds.slice(i + 1);
            const suffix = remaining.length ? ` Skipped remaining tasks: ${remaining.join(', ')}.` : '';
            core.setFailed(`Error updating custom fields on task ${taskId}: ${formatErrorMessage(error)}.${suffix}`);
            return;
        }
    }
}

async function updateTaskCustomFields(client, taskId, customFields) {
    console.info(`Updating custom fields on task ${taskId}`);
    await client.tasks.updateTask({ data: { custom_fields: customFields } }, taskId, {});
}

async function updateAsanaTaskTypeStatusAction() {
    const client = buildAsanaClient();
    const taskId = core.getInput('asana-task-id', { required: true });
    const customType = core.getInput('asana-task-custom-type');
    const customTypeStatusOption = core.getInput('asana-task-custom-type-status-option');

    if (!customTypeStatusOption) {
        core.setFailed('asana-task-custom-type-status-option is required');
        return;
    }

    const data = customType
        ? {
              resource_subtype: 'custom',
              custom_type: customType,
              custom_type_status_option: customTypeStatusOption,
          }
        : { custom_type_status_option: customTypeStatusOption };

    try {
        console.info(`Updating custom type/status on task ${taskId}`);
        await client.tasks.updateTask({ data }, taskId, {});
    } catch (error) {
        console.error(`Error updating custom type/status on task ${taskId}:`, JSON.stringify(error));
        core.setFailed(`Error updating custom type/status on task ${taskId}: ${formatErrorMessage(error)}`);
    }
}

async function addTaskToProject(client, taskId, projectId, sectionId) {
    if (!sectionId) {
        console.info('adding asana task to project', projectId);
        try {
            const body = {
                data: {
                    project: projectId,
                    insert_after: null,
                },
            };
            const opts = {};
            return await client.tasks.addProjectForTask(body, taskId, opts);
        } catch (error) {
            console.error('rejecting promise', error);
        }
    } else {
        console.info(`adding asana task to section ${sectionId} in project ${projectId}`);
        try {
            const body = {
                data: {
                    project: projectId,
                    section: sectionId,
                },
            };
            const opts = {};
            return await client.tasks.addProjectForTask(body, taskId, opts);
        } catch (error) {
            console.error('rejecting promise', error);
        }
    }
}

async function addCommentToPRTask() {
    const pullRequest = github.context.payload.pull_request;
    const taskComment = `PR: ${pullRequest.html_url}`;
    const isPinned = core.getInput('is-pinned') === 'true';

    const client = buildAsanaClient();

    const foundTasks = await findAsanaTasks();

    const comments = [];
    const failures = [];
    for (const taskId of foundTasks) {
        const comment = await createStory(client, taskId, taskComment, isPinned);
        if (comment == null) {
            failures.push(taskId);
        }
        comments.push(comment);
    }

    if (failures.length > 0) {
        core.setFailed(`Failed to post PR comments to tasks: ${failures.join(', ')}`);
    }
    return comments;
}

async function createPullRequestTask() {
    const client = buildAsanaClient();
    const pullRequest = github.context.payload.pull_request;
    const asanaProjectId = core.getInput('asana-project', { required: true });

    console.info('creating asana task from pull request', pullRequest.title);

    const taskDescription = `Description: ${pullRequest.body}`;
    const taskName = `Community Pull Request: ${pullRequest.title}`;
    const taskComment = `Link to Pull Request: ${pullRequest.html_url}`;

    const result = await createTaskWithComment(client, taskName, taskDescription, taskComment, asanaProjectId);
    if (result == null) {
        core.setFailed(`Failed to create Asana task: ${taskName}`);
    } else if (result.commentFailed) {
        core.setFailed(`Failed to post comment on Asana task ${result.taskId}`);
    }
    return result;
}

async function completePRTask() {
    const isComplete = core.getInput('is-complete') === 'true';

    const foundTasks = await findAsanaTasks();

    const taskIds = [];
    const failures = [];
    for (const taskId of foundTasks) {
        console.info('marking task', taskId, isComplete ? 'complete' : 'incomplete');
        const ok = await completeAsanaTask(taskId, isComplete);
        if (!ok) {
            failures.push(taskId);
        }
        taskIds.push(taskId);
    }
    if (failures.length > 0) {
        core.setFailed(`Failed to mark tasks ${isComplete ? 'complete' : 'incomplete'}: ${failures.join(', ')}`);
    }
    return taskIds;
}

async function checkPRMembership() {
    const pullRequest = github.context.payload.pull_request;
    const org = pullRequest.base.repo.owner.login;
    const user = pullRequest.user.login;
    const head = pullRequest.head.user.login;

    console.info(`PR opened/reopened by ${user}, checking membership in ${org}`);
    if (head === org) {
        console.log(user, `belongs to duckduckgo}`);
        core.setOutput('external', false);
    } else {
        console.log(user, `does not belong to duckduckgo}`);
        core.setOutput('external', true);
    }
}

async function getLatestRepositoryRelease() {
    const githubPAT = core.getInput('github-pat', { required: true });
    const githubClient = buildGithubClient(githubPAT);
    const org = core.getInput('github-org', { required: true });
    const repo = core.getInput('github-repository', { required: true });

    try {
        await githubClient
            .request('GET /repos/{owner}/{repo}/releases/latest', {
                owner: org,
                repo,
                headers: {
                    'X-GitHub-Api-Version': '2022-11-28',
                },
            })
            .then((response) => {
                const version = response.data.tag_name;
                console.log(repo, `latest version is ${version}`);
                core.setOutput('version', version);
            });
    } catch (error) {
        console.log(repo, `can't find latest version ${error}`);
        core.setFailed(`can't find latest version for ${repo}`);
    }
}

async function findTaskInSection(client, sectionId, name) {
    try {
        console.log('searching tasks in section', sectionId);
        const result = await client.tasks.getTasksForSection(sectionId);
        const task = result.data.find((task) => task.name === name);
        if (!task) {
            console.log('task not found');
            return '0';
        }
        console.info('task found', task.gid);
        return task.gid;
    } catch (error) {
        console.error('rejecting promise', error);
        return null;
    }
}

async function createTask(
    client,
    name,
    description,
    projectId,
    sectionId = '',
    tags = [],
    collaborators = [],
    assignee = '',
    customFields = '',
) {
    const taskOpts = {
        name,
        notes: description,
        projects: [projectId],
        tags,
        followers: collaborators,
    };

    if (assignee) {
        taskOpts.assignee = assignee;
    }

    if (customFields) {
        try {
            taskOpts.custom_fields = JSON.parse(customFields);
        } catch (error) {
            console.error(`Invalid custom fields JSON: ${customFields}`);
        }
    }

    if (sectionId) {
        console.log('checking for duplicate task before creating a new one', name);
        const existingTaskId = await findTaskInSection(client, sectionId, name);
        if (existingTaskId === null) {
            return null;
        }
        if (existingTaskId !== '0') {
            console.log('task already exists, skipping');
            core.setOutput('taskId', existingTaskId);
            core.setOutput('duplicate', true);
            return existingTaskId;
        }

        taskOpts.memberships = [{ project: projectId, section: sectionId }];
    }

    const body = { data: taskOpts };
    const opts = {};

    console.log(`creating new task with options:='${JSON.stringify(taskOpts)}'`);
    try {
        const result = await client.tasks.createTask(body, opts);
        const createdTaskId = result.data.gid;
        console.log('task created', createdTaskId);
        core.setOutput('taskId', createdTaskId);
        core.setOutput('duplicate', false);
        return createdTaskId;
    } catch (error) {
        console.error('rejecting promise', JSON.stringify(error));
        return null;
    }
}

async function createAsanaTask() {
    const client = buildAsanaClient();

    const projectId = core.getInput('asana-project', { required: true });
    const sectionId = core.getInput('asana-section');
    const taskName = core.getInput('asana-task-name', { required: true });
    const taskDescription = core.getInput('asana-task-description', { required: true });
    const tags = getArrayFromInput(core.getInput('asana-tags'));
    const collaborators = getArrayFromInput(core.getInput('asana-collaborators'));
    const assignee = core.getInput('asana-task-assignee');
    const customFields = core.getInput('asana-task-custom-fields');

    const result = await createTask(client, taskName, taskDescription, projectId, sectionId, tags, collaborators, assignee, customFields);
    if (result === null) {
        core.setFailed(`Failed to create Asana task: ${taskName}`);
    }
    return result;
}

function matchesPattern(pattern, filePath) {
    if (pattern === filePath) {
        return true;
    }

    const hasLeadingStar = pattern.startsWith('*');
    const hasTrailingStar = pattern.endsWith('*');

    let literal = pattern;
    while (literal.startsWith('*')) {
        literal = literal.slice(1);
    }
    while (literal.endsWith('*')) {
        literal = literal.slice(0, -1);
    }

    if (hasLeadingStar && hasTrailingStar) {
        return literal === '' || filePath.includes(literal);
    }
    if (hasLeadingStar) {
        return filePath.endsWith(literal);
    }
    if (hasTrailingStar) {
        return filePath.startsWith(literal);
    }
    return false;
}

function resolveCustomFieldsForFiles(fieldMap, changedFiles) {
    const fallbackFields = fieldMap['*'];
    const patterns = Object.entries(fieldMap).filter(([pattern]) => pattern !== '*');
    const resolved = {};

    for (const [pattern, fields] of patterns) {
        const anyFileMatches = changedFiles.some((file) => matchesPattern(pattern, file));
        if (!anyFileMatches) {
            continue;
        }
        for (const [fieldGid, value] of Object.entries(fields)) {
            if (!(fieldGid in resolved)) {
                resolved[fieldGid] = value;
            }
        }
    }

    // The "*" fallback only fills in fields that no specific pattern set.
    if (fallbackFields) {
        for (const [fieldGid, value] of Object.entries(fallbackFields)) {
            if (!(fieldGid in resolved)) {
                resolved[fieldGid] = value;
            }
        }
    }

    return resolved;
}

async function getChangedFiles(githubClient, owner, repo, pullNumber) {
    const files = [];
    const perPage = 100;
    let page = 1;

    while (true) {
        const response = await githubClient.request('GET /repos/{owner}/{repo}/pulls/{pull_number}/files', {
            owner,
            repo,
            pull_number: pullNumber,
            per_page: perPage,
            page,
            headers: {
                'X-GitHub-Api-Version': '2022-11-28',
            },
        });
        const data = response.data || [];
        files.push(...data.map((file) => file.filename));
        if (data.length < perPage) {
            break;
        }
        page++;
    }

    return files;
}

async function setCustomFieldsFromDiff() {
    const githubPAT = core.getInput('github-pat', { required: true });
    const githubClient = buildGithubClient(githubPAT);
    const org = core.getInput('github-org', { required: true });
    const repo = core.getInput('github-repository', { required: true });
    const pullNumber = core.getInput('github-pr', { required: true });
    const fieldMapInput = core.getInput('custom-field-map', { required: true });

    const fieldMap = parseCustomFieldMap(fieldMapInput);
    if (fieldMap === null) {
        return;
    }

    const changedFiles = await getChangedFiles(githubClient, org, repo, pullNumber);
    console.info(`PR #${pullNumber} changed ${changedFiles.length} file(s)`);

    const customFields = resolveCustomFieldsForFiles(fieldMap, changedFiles);
    if (Object.keys(customFields).length === 0) {
        console.info('No custom fields matched the changed files; nothing to do');
        return;
    }
    console.info('Setting custom fields:', JSON.stringify(customFields));

    const client = buildAsanaClient();
    const foundTasks = await findAsanaTasks();

    for (let i = 0; i < foundTasks.length; i++) {
        const taskId = foundTasks[i];
        try {
            await updateTaskCustomFields(client, taskId, customFields);
        } catch (error) {
            console.error(`Error updating custom fields on task ${taskId}:`, JSON.stringify(error));
            const remaining = foundTasks.slice(i + 1);
            const suffix = remaining.length ? ` Skipped remaining tasks: ${remaining.join(', ')}.` : '';
            core.setFailed(`Error updating custom fields on task ${taskId}: ${formatErrorMessage(error)}.${suffix}`);
            return;
        }
    }
}

async function addTaskPRDescription() {
    const githubPAT = core.getInput('github-pat');
    const githubClient = buildGithubClient(githubPAT);
    const org = core.getInput('github-org', { required: true });
    const repo = core.getInput('github-repository', { required: true });
    const pr = core.getInput('github-pr', { required: true });
    const projectId = core.getInput('asana-project', { required: true });
    const taskId = core.getInput('asana-task-id', { required: true });

    githubClient
        .request('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
            owner: org,
            repo,
            pull_number: pr,
            headers: {
                'X-GitHub-Api-Version': '2022-11-28',
            },
        })
        .then((response) => {
            console.log(response.data.body);
            const body = response.data.body;
            const asanaTaskMessage = `Asana: https://app.asana.com/0/${projectId}/${taskId}/f`;
            const updatedBody = `${asanaTaskMessage} \n\n ----- \n${body}`;

            githubClient
                .request('PATCH /repos/{owner}/{repo}/pulls/{pull_number}', {
                    owner: org,
                    repo,
                    pull_number: pr,
                    body: updatedBody,
                    headers: {
                        'X-GitHub-Api-Version': '2022-11-28',
                    },
                })
                .catch((error) => core.error(error));
        });
}

async function getAsanaUserID() {
    const ghUsername = core.getInput('github-username') || github.context.payload.pull_request.user.login;
    const githubPAT = core.getInput('github-pat', { required: true });
    const githubClient = buildGithubClient(githubPAT);
    const org = 'duckduckgo';
    const repo = 'internal-github-asana-utils';

    console.log(`Looking up Asana user ID for ${ghUsername}`);
    try {
        await githubClient
            .request('GET /repos/{owner}/{repo}/contents/user_map.yml', {
                owner: org,
                repo,
                headers: {
                    'X-GitHub-Api-Version': '2022-11-28',
                    Accept: 'application/vnd.github.raw+json',
                },
            })
            .then((response) => {
                const userMap = yaml.load(response.data);
                if (ghUsername in userMap) {
                    core.setOutput('asanaUserId', userMap[ghUsername]);
                } else {
                    core.setOutput('userNotFound', 'true');
                    core.setFailed(`User ${ghUsername} not found in user map`);
                }
            });
    } catch (error) {
        core.setFailed(error);
    }
}

async function findAsanaTaskId() {
    const foundTasks = await findAsanaTasks();

    if (foundTasks.length > 0) {
        core.setOutput('asanaTaskId', foundTasks[0]);
    } else {
        core.setFailed(`Can't find an Asana task with the expected prefix`);
    }
}

async function getTaskPermalink() {
    const asanaTaskId = core.getInput('asana-task-id', { required: true });
    const client = buildAsanaClient();

    console.log('Getting permalink for task', asanaTaskId);
    try {
        const response = await client.tasks.getTask(asanaTaskId);
        if (response && response.data) {
            core.setOutput('asanaTaskPermalink', response.data.permalink_url);
            console.log(`Task permalink: ${response.data.permalink_url}`);
        }
    } catch (error) {
        core.setFailed(`Failed to retrieve task ${asanaTaskId}:`, JSON.stringify(error));
    }
}

async function findAsanaTaskIds() {
    const foundTasks = await findAsanaTasks();

    if (foundTasks.length > 0) {
        core.setOutput('asanaTaskIds', foundTasks.join(','));
    } else {
        core.setFailed(`Can't find any Asana tasks with the expected prefix`);
    }
}

async function postCommentAsanaTask() {
    const client = buildAsanaClient();

    const taskIds = getArrayFromInput(core.getInput('asana-task-id'));
    const taskComment = core.getInput('asana-task-comment');
    const isPinned = core.getInput('asana-task-comment-pinned') === 'true';
    const isHtml = core.getInput('asana-task-comment-is-html') === 'true';

    if (taskIds.length === 0) {
        core.setFailed(`No valid task IDs provided`);
        return;
    }

    let success = true;
    for (const taskId of taskIds) {
        console.info(`Adding comment to Asana task ${taskId}`);
        const comment = await createStory(client, taskId, taskComment, isPinned, isHtml);
        if (comment == null) {
            console.error(`Failed to add comment to task ${taskId}`);
            success = false;
        }
    }

    if (success) {
        console.info(`Comments added to ${taskIds.length} Asana task(s)`);
    } else {
        core.setFailed(`Failed to post comments to one or more Asana tasks`);
    }
}

async function markAsanaTaskComplete() {
    const taskId = core.getInput('asana-task-id', { required: true });
    const isComplete = core.getInput('is-complete') === 'true';

    const ok = await completeAsanaTask(taskId, isComplete);
    if (!ok) {
        core.setFailed(`Error completing task ${taskId}`);
    }
    return ok;
}

async function completeAsanaTask(taskId, completed) {
    const client = buildAsanaClient();
    const body = {
        data: {
            completed,
        },
    };
    const opts = {};
    try {
        await client.tasks.updateTask(body, taskId, opts);
        return true;
    } catch (error) {
        console.error('Error completing task:', JSON.stringify(error));
        return false;
    }
}

async function sendMessage(client, channelId, message) {
    try {
        const response = await client.createPost({
            channel_id: channelId,
            message,
        });
        console.log('Message sent:', response);
    } catch (error) {
        core.setFailed(`Error sending message`);
    }
}

async function sendMattermostMessage() {
    const channelName = core.getInput('mattermost-channel-name');
    const message = core.getInput('mattermost-message');
    const teamId = core.getInput('mattermost-team-id');

    const client = buildMattermostClient();

    const channel = await client.getChannelByName(teamId, channelName);
    if (channel) {
        console.log(`Channel "${channel.id}" found.`);
        await sendMessage(client, channel.id, message);
    } else {
        core.setFailed(`Channel "${channelName}" not found.`);
    }
}

async function action() {
    const action = core.getInput('action', { required: true });
    console.info('calling', action);

    switch (action) {
        case 'create-asana-issue-task': {
            await createIssueTask();
            break;
        }
        case 'notify-pr-approved': {
            await notifyPRApproved();
            break;
        }
        case 'notify-pr-merged': {
            await completePRTask();
            break;
        }
        case 'check-pr-membership': {
            await checkPRMembership();
            break;
        }
        case 'add-asana-comment': {
            await addCommentToPRTask();
            break;
        }
        case 'add-task-asana-project': {
            await addTaskToAsanaProject();
            break;
        }
        case 'create-asana-pr-task': {
            await createPullRequestTask();
            break;
        }
        case 'get-latest-repo-release': {
            await getLatestRepositoryRelease();
            break;
        }
        case 'create-asana-task': {
            await createAsanaTask();
            break;
        }
        case 'add-task-pr-description': {
            await addTaskPRDescription();
            break;
        }
        case 'set-asana-custom-fields-from-diff': {
            await setCustomFieldsFromDiff();
            break;
        }
        case 'get-asana-user-id': {
            await getAsanaUserID();
            break;
        }
        case 'find-asana-task-id': {
            await findAsanaTaskId();
            break;
        }
        case 'find-asana-task-ids': {
            await findAsanaTaskIds();
            break;
        }
        case 'post-comment-asana-task': {
            await postCommentAsanaTask();
            break;
        }
        case 'build-mention-comment': {
            await buildMentionComment();
            break;
        }
        case 'build-review-rerequest-comment': {
            await buildReviewRerequestComment();
            break;
        }
        case 'send-mattermost-message': {
            await sendMattermostMessage();
            break;
        }
        case 'get-asana-task-permalink': {
            await getTaskPermalink();
            break;
        }
        case 'mark-asana-task-complete': {
            await markAsanaTaskComplete();
            break;
        }
        case 'update-task-custom-fields': {
            await updateTaskCustomFieldsAction();
            break;
        }
        case 'update-asana-task-type-status': {
            await updateAsanaTaskTypeStatusAction();
            break;
        }
        default:
            core.setFailed(`unexpected action ${action}`);
    }
}

// Parse the `user-map` input (GitHub login -> Asana user GID) into a map keyed
// by lowercased login. Never fails the step: an invalid map is warned about and
// treated as empty.
function parseUserMap() {
    let map = {};
    try {
        const parsed = JSON.parse(core.getInput('user-map') || '{}');
        // Accept only a plain object; null, arrays and primitives are valid JSON
        // but would either crash Object.entries (null) or iterate nonsense.
        if (isPlainObject(parsed)) {
            map = parsed;
        } else {
            core.warning('user-map is not a JSON object; ignoring.');
        }
    } catch (e) {
        core.warning(`Could not parse user-map: ${e}`);
    }
    const mapLower = {};
    for (const [login, gid] of Object.entries(map)) {
        mapLower[login.toLowerCase()] = gid;
    }
    return mapLower;
}

// Escape text so it can't break Asana's HTML parser.
function escapeHtml(value) {
    return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Gate a PR review comment on @-mentions of users in `user-map`, and, when a
// mapped user is tagged, build an Asana HTML comment that @-mentions them.
// Reads the comment text from the review (pull_request_review) or inline
// comment (pull_request_review_comment) event payload. Sets two outputs:
//   shouldPost     - 'true' only when a mapped user was @-mentioned
//   mentionComment - the html_text body to post (when shouldPost is 'true')
async function buildMentionComment() {
    const eventName = github.context.eventName;
    const payload = github.context.payload;

    let body, permalink;
    if (eventName === 'pull_request_review') {
        body = payload.review?.body || '';
        permalink = payload.review?.html_url;
    } else if (eventName === 'pull_request_review_comment' || eventName === 'issue_comment') {
        // Inline code comment, or a top-level PR conversation comment.
        body = payload.comment?.body || '';
        permalink = payload.comment?.html_url;
    } else {
        console.info(`Unsupported event ${eventName}; skipping mention sync.`);
        return;
    }

    if (!body.trim()) {
        console.info('Empty comment body; nothing to forward.');
        return;
    }

    const mapLower = parseUserMap();

    // Collect @-mentions; the leading boundary avoids matching email local-parts.
    const mentioned = new Set();
    const re = /(^|[^A-Za-z0-9_@/])@([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))/g;
    let m;
    while ((m = re.exec(body)) !== null) {
        mentioned.add(m[2].toLowerCase());
    }
    const tagged = [...mentioned].filter((login) => mapLower[login]);

    if (tagged.length === 0) {
        console.info('No mapped user @-mentioned; skipping mention sync.');
        return;
    }

    const mentionsHtml = tagged.map((login) => `<a data-asana-gid="${mapLower[login]}"/>`).join(' ');
    const mentions = `<body>${mentionsHtml} has been mentioned in PR <a href="${escapeHtml(permalink)}">${escapeHtml(permalink)}</a></body>`;

    core.setOutput('shouldPost', 'true');
    core.setOutput('mentionComment', mentions);
    console.info(`Mapped users tagged: ${tagged.join(', ')}`);
}

async function hasSubmittedReview(githubClient, owner, repo, pullNumber, reviewer) {
    const perPage = 100;
    let page = 1;

    while (true) {
        const response = await githubClient.request('GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews', {
            owner,
            repo,
            pull_number: pullNumber,
            per_page: perPage,
            page,
            headers: {
                'X-GitHub-Api-Version': '2022-11-28',
            },
        });
        const data = response.data || [];
        // A pending review is an unsubmitted draft, so it doesn't count.
        if (data.some((review) => review.state !== 'PENDING' && review.user?.login?.toLowerCase() === reviewer.toLowerCase())) {
            return true;
        }
        if (data.length < perPage) {
            return false;
        }
        page++;
    }
}

// On a `pull_request` `review_requested` event, build an Asana HTML comment
// that @-mentions the requested reviewer, but only when the review is a
// re-request. GitHub sends the same event for first requests and re-requests,
// so a request counts as a re-request when the reviewer has already submitted
// a review on the PR. Sets the same outputs as build-mention-comment:
//   shouldPost     - 'true' only for a re-request of a mapped reviewer
//   mentionComment - the html_text body to post (when shouldPost is 'true')
async function buildReviewRerequestComment() {
    const eventName = github.context.eventName;
    const payload = github.context.payload;

    if (eventName !== 'pull_request' || payload.action !== 'review_requested') {
        console.info(`Unsupported event ${eventName}.${payload.action}; skipping review re-request sync.`);
        return;
    }

    const reviewer = payload.requested_reviewer?.login;
    if (!reviewer) {
        // Team review requests carry requested_team instead of a user.
        console.info('Review was not requested from a user; skipping review re-request sync.');
        return;
    }

    const mapLower = parseUserMap();
    const reviewerGid = mapLower[reviewer.toLowerCase()];
    if (!reviewerGid) {
        console.info(`Reviewer ${reviewer} is not in user-map; skipping review re-request sync.`);
        return;
    }

    const pullRequest = payload.pull_request;
    const { owner, repo } = github.context.repo;
    const githubPAT = core.getInput('github-pat', { required: true });
    const githubClient = buildGithubClient(githubPAT, github.context.apiUrl);

    let hasReviewed;
    try {
        hasReviewed = await hasSubmittedReview(githubClient, owner, repo, pullRequest.number, reviewer);
    } catch (error) {
        core.setFailed(`Failed to list reviews for PR #${pullRequest.number}: ${formatErrorMessage(error)}`);
        return;
    }

    if (!hasReviewed) {
        console.info(`${reviewer} has not reviewed PR #${pullRequest.number} yet; this is a first request, skipping.`);
        return;
    }

    const url = escapeHtml(pullRequest.html_url);
    const comment = `<body><a data-asana-gid="${reviewerGid}"/>, your review has been re-requested on <a href="${url}">${url}</a></body>`;

    core.setOutput('shouldPost', 'true');
    core.setOutput('mentionComment', comment);
    console.info(`Review re-requested from ${reviewer}`);
}

module.exports = {
    action,
    default: action,
    withAsanaRateLimit,
};
