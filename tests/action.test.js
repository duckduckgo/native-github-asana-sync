const core = require('@actions/core');
const github = require('@actions/github');
const { Octokit } = require('@octokit/core'); // Use named import if possible
const asana = require('asana');
const yaml = require('js-yaml');
const { Client4 } = require('@mattermost/client');

// Import the function to test
const { action, withAsanaRateLimit } = require('../action');

// --- Mock Data ---

const mockGithubContextPayload = {
    pull_request: {
        html_url: 'https://github.com/test-owner/test-repo/pull/123',
        title: 'Test Pull Request',
        body: 'This PR fixes bugs.\n\nCloses https://app.asana.com/0/1111/2222\nFixes https://app.asana.com/0/project/1111/task/3333/f\nRelated: https://app.asana.com/0/1111/4444',
        user: { login: 'test-user' },
        base: { repo: { owner: { login: 'test-owner' } } },
        head: { user: { login: 'test-user' } }, // Internal user example
    },
    issue: {
        html_url: 'https://github.com/test-owner/test-repo/issues/456',
        title: 'Test Issue',
        body: 'This is a test issue description.',
        user: { login: 'test-user' },
    },
};

const mockAsanaTask = {
    gid: '2222',
    name: 'Mock Asana Task',
    permalink_url: 'https://app.asana.com/0/1111/2222/f',
};

const mockAsanaCreatedTask = {
    data: {
        gid: '5555',
        name: 'Newly Created Task',
        permalink_url: 'https://app.asana.com/0/1111/5555/f',
    },
};

const mockAsanaStory = {
    gid: 'story-1',
    text: 'Mock story comment',
};

const mockAsanaProject = '1111';
const mockAsanaSection = 'section-123';
const mockAsanaUserId = 'asana-user-123';
const mockAsanaTagId = 'tag-456';
const mockAsanaCollaboratorId = 'collab-789';

const mockGithubRelease = {
    data: {
        tag_name: 'v1.2.3',
    },
};

const mockGithubPrData = {
    data: {
        body: 'Original PR body.',
    },
};

const mockUserMap = {
    'test-user': mockAsanaUserId,
    'another-user': 'another-asana-id',
};

const mockMattermostChannel = {
    id: 'channel-abc',
    name: 'test-channel',
};
const mockMattermostTeamId = 'team-xyz';

// --- Mocks ---

// Mock @actions/core
jest.mock('@actions/core', () => ({
    getInput: jest.fn(),
    setOutput: jest.fn(),
    setFailed: jest.fn(),
    warning: jest.fn(),
}));

// Mock @actions/github
jest.mock('@actions/github', () => ({
    context: {
        payload: {}, // Will be overridden in tests
    },
}));

// Mock asana
// Mirrors the asana client's Collection: `data` is one page, `nextPage()` resolves to { data: null } after the last page.
function asanaCollection(...pages) {
    return pages.reduceRight((next, data) => ({ data, nextPage: jest.fn().mockResolvedValue(next) }), { data: null });
}

const mockAsanaClient = {
    stories: {
        createStoryForTask: jest.fn().mockResolvedValue(mockAsanaStory),
    },
    tasks: {
        createTask: jest.fn().mockResolvedValue(mockAsanaCreatedTask),
        addProjectForTask: jest.fn().mockResolvedValue({}),
        updateTask: jest.fn().mockResolvedValue({}),
        getTasksForSection: jest.fn().mockResolvedValue(asanaCollection([])), // Default: no existing tasks
        getTasksForProject: jest.fn().mockResolvedValue(asanaCollection([])),
        getTask: jest.fn().mockResolvedValue(mockAsanaTask),
    },
    sections: {
        addTaskForSection: jest.fn().mockResolvedValue({}),
    },
};
const mockAsanaAuthorize = jest.fn().mockResolvedValue(mockAsanaClient); // Mock authorize separately
const mockAsanaUseAccessToken = jest.fn(() => ({
    // Mock chained call
    authorize: mockAsanaAuthorize,
}));
jest.mock('asana', () => ({
    Client: {
        create: jest.fn(() => ({
            useAccessToken: mockAsanaUseAccessToken,
        })),
    },
    ApiClient: {
        instance: {
            authentications: {
                token: { accessToken: null },
            },
            defaultHeaders: {},
        },
    },
    TasksApi: jest.fn(() => mockAsanaClient.tasks),
    StoriesApi: jest.fn(() => mockAsanaClient.stories),
    SectionsApi: jest.fn(() => mockAsanaClient.sections),
    UsersApi: jest.fn(() => ({})),
}));

// Mock @octokit/core
const mockOctokitRequest = jest.fn();
jest.mock('@octokit/core', () => ({
    Octokit: jest.fn().mockImplementation(() => ({
        request: mockOctokitRequest,
    })),
}));

// Mock js-yaml
jest.mock('js-yaml', () => ({
    load: jest.fn(),
}));

// Mock @mattermost/client
const mockMattermostClientInstance = {
    setUrl: jest.fn(),
    setToken: jest.fn(),
    createPost: jest.fn().mockResolvedValue({ id: 'post-123' }),
    getChannelByName: jest.fn().mockResolvedValue(mockMattermostChannel),
};
jest.mock('@mattermost/client', () => ({
    Client4: jest.fn(() => mockMattermostClientInstance),
}));

// --- Test Suite ---

describe('GitHub Asana Sync Action', () => {
    // Helper function to set input mocks
    function mockGetInput(inputs) {
        core.getInput.mockImplementation((name, options) => {
            // Handle required option check if needed (basic version here)
            if (options?.required && !inputs[name]) {
                throw new Error(`Input required and not supplied: ${name}`);
            }
            return inputs[name] || '';
        });
    }

    beforeEach(() => {
        // Reset mocks before each test
        jest.clearAllMocks();

        // Reset github context payload
        github.context.payload = JSON.parse(JSON.stringify(mockGithubContextPayload)); // Deep clone

        // Default mock implementations
        mockGetInput({
            'asana-pat': 'mock-asana-pat',
            'github-pat': 'mock-github-pat',
            'mattermost-token': 'mock-mattermost-token',
            'trigger-phrase': 'Closes',
        });
        mockOctokitRequest.mockResolvedValue({}); // Default success for Octokit
        yaml.load.mockReturnValue(mockUserMap); // Default user map
        mockAsanaClient.tasks.getTasksForSection.mockResolvedValue(asanaCollection([])); // Default: no tasks in section
        mockMattermostClientInstance.getChannelByName.mockResolvedValue(mockMattermostChannel); // Default: channel found
    });

    // --- Test Cases for each Action ---

    describe('action: create-asana-issue-task', () => {
        it('should create an Asana task from a GitHub issue', async () => {
            mockGetInput({
                action: 'create-asana-issue-task',
                'asana-pat': 'mock-asana-pat',
                'asana-project': mockAsanaProject,
            });
            github.context.payload.pull_request = undefined; // Ensure issue context is used

            await action();

            expect(asana.TasksApi).toHaveBeenCalled();
            expect(asana.StoriesApi).toHaveBeenCalled();

            expect(mockAsanaClient.tasks.createTask).toHaveBeenCalledWith(
                expect.objectContaining({
                    data: expect.objectContaining({
                        name: `Github Issue: ${mockGithubContextPayload.issue.title}`,
                        notes: `Description: ${mockGithubContextPayload.issue.body}`,
                        projects: [mockAsanaProject],
                    }),
                }),
                {},
            );

            // Wait for the promise chain in createTaskWithComment
            await Promise.resolve(); // Allow microtasks to run

            expect(mockAsanaClient.stories.createStoryForTask).toHaveBeenCalledWith(
                expect.objectContaining({
                    data: expect.objectContaining({
                        text: `Link to Issue: ${mockGithubContextPayload.issue.html_url}`,
                        is_pinned: true,
                    }),
                }),
                mockAsanaCreatedTask.data.gid,
                {},
            );
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('should fail if task creation rejects', async () => {
            mockGetInput({
                action: 'create-asana-issue-task',
                'asana-pat': 'mock-asana-pat',
                'asana-project': mockAsanaProject,
            });
            github.context.payload.pull_request = undefined;
            mockAsanaClient.tasks.createTask.mockRejectedValueOnce(new Error('boom'));

            await action();

            expect(mockAsanaClient.stories.createStoryForTask).not.toHaveBeenCalled();
            expect(core.setFailed).toHaveBeenCalledWith(
                `Failed to create Asana task: Github Issue: ${mockGithubContextPayload.issue.title}`,
            );
        });

        it('should fail if comment creation rejects after task is created', async () => {
            mockGetInput({
                action: 'create-asana-issue-task',
                'asana-pat': 'mock-asana-pat',
                'asana-project': mockAsanaProject,
            });
            github.context.payload.pull_request = undefined;
            mockAsanaClient.stories.createStoryForTask.mockRejectedValueOnce(new Error('boom'));

            await action();

            expect(mockAsanaClient.tasks.createTask).toHaveBeenCalled();
            expect(core.setFailed).toHaveBeenCalledWith(`Failed to post comment on Asana task ${mockAsanaCreatedTask.data.gid}`);
        });
    });

    describe('action: notify-pr-approved', () => {
        it('should add a comment to linked Asana tasks on PR approval', async () => {
            mockGetInput({
                action: 'notify-pr-approved',
                'asana-pat': 'mock-asana-pat',
                'trigger-phrase': 'Closes', // Matches body
            });
            github.context.payload.issue = undefined; // Ensure PR context is used

            await action();

            expect(asana.StoriesApi).toHaveBeenCalled();
            expect(mockAsanaClient.stories.createStoryForTask).toHaveBeenCalledTimes(1); // Only 'Closes' matches trigger
            expect(mockAsanaClient.stories.createStoryForTask).toHaveBeenCalledWith(
                expect.objectContaining({
                    data: expect.objectContaining({
                        text: `PR: ${mockGithubContextPayload.pull_request.html_url} has been approved`,
                        is_pinned: false,
                    }),
                }),
                '2222', // Task ID from the 'Closes' link
                {},
            );
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('should respect the asana-project filter', async () => {
            mockGetInput({
                action: 'notify-pr-approved',
                'asana-pat': 'mock-asana-pat',
                'trigger-phrase': 'Closes',
                'asana-project': '3333', // Project ID from the second 'Closes' link
            });
            github.context.payload.issue = undefined; // Ensure PR context is used
            github.context.payload.pull_request.body =
                'This PR fixes bugs.\n\nCloses https://app.asana.com/0/1111/2222\nCloses https://app.asana.com/0/project/3333/task/4444/f';

            await action();

            expect(mockAsanaClient.stories.createStoryForTask).toHaveBeenCalledTimes(1);
            expect(mockAsanaClient.stories.createStoryForTask).toHaveBeenCalledWith(
                expect.objectContaining({
                    data: expect.objectContaining({
                        text: `PR: ${mockGithubContextPayload.pull_request.html_url} has been approved`,
                        is_pinned: false,
                    }),
                }),
                '4444', // Task ID from the second 'Closes' link
                {},
            );
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('should fail if any comment post fails but continue through remaining tasks', async () => {
            mockGetInput({
                action: 'notify-pr-approved',
                'asana-pat': 'mock-asana-pat',
                'trigger-phrase': '',
                'is-complete': 'true',
            });
            github.context.payload.issue = undefined;
            mockAsanaClient.stories.createStoryForTask
                .mockResolvedValueOnce(mockAsanaStory)
                .mockRejectedValueOnce(new Error('boom'))
                .mockResolvedValueOnce(mockAsanaStory);

            await action();

            expect(mockAsanaClient.stories.createStoryForTask).toHaveBeenCalledTimes(3);
            expect(core.setFailed).toHaveBeenCalledWith('Failed to post PR approved comments to tasks: 3333');
        });
    });

    describe('action: notify-pr-merged', () => {
        it('should mark linked Asana tasks as complete', async () => {
            mockGetInput({
                action: 'notify-pr-merged',
                'asana-pat': 'mock-asana-pat',
                'trigger-phrase': 'Closes',
                'is-complete': 'true',
            });
            github.context.payload.issue = undefined;

            await action();

            expect(asana.TasksApi).toHaveBeenCalled();
            expect(mockAsanaClient.tasks.updateTask).toHaveBeenCalledTimes(1);
            expect(mockAsanaClient.tasks.updateTask).toHaveBeenCalledWith(
                {
                    data: {
                        completed: true,
                    },
                },
                '2222',
                {},
            );
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('should mark linked Asana tasks as incomplete', async () => {
            mockGetInput({
                action: 'notify-pr-merged',
                'asana-pat': 'mock-asana-pat',
                'trigger-phrase': 'Closes',
                'is-complete': 'false', // Or omitted
            });
            github.context.payload.issue = undefined;

            await action();

            expect(asana.TasksApi).toHaveBeenCalled();
            expect(mockAsanaClient.tasks.updateTask).toHaveBeenCalledTimes(1);
            expect(mockAsanaClient.tasks.updateTask).toHaveBeenCalledWith(
                {
                    data: {
                        completed: false,
                    },
                },
                '2222',
                {},
            );
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('should mark multiple Asana tasks as complete', async () => {
            mockGetInput({
                action: 'notify-pr-merged',
                'asana-pat': 'mock-asana-pat',
                'trigger-phrase': '',
                'is-complete': 'true',
            });
            github.context.payload.issue = undefined;

            await action();

            expect(asana.TasksApi).toHaveBeenCalled();
            expect(mockAsanaClient.tasks.updateTask).toHaveBeenCalledTimes(3);
            expect(mockAsanaClient.tasks.updateTask).toHaveBeenCalledWith(
                {
                    data: {
                        completed: true,
                    },
                },
                '2222',
                {},
            );
            expect(mockAsanaClient.tasks.updateTask).toHaveBeenCalledWith(
                {
                    data: {
                        completed: true,
                    },
                },
                '3333',
                {},
            );
            expect(mockAsanaClient.tasks.updateTask).toHaveBeenCalledWith(
                {
                    data: {
                        completed: true,
                    },
                },
                '4444',
                {},
            );
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('should fail once aggregating failures across multiple tasks', async () => {
            mockGetInput({
                action: 'notify-pr-merged',
                'asana-pat': 'mock-asana-pat',
                'trigger-phrase': '',
                'is-complete': 'true',
            });
            github.context.payload.issue = undefined;
            mockAsanaClient.tasks.updateTask
                .mockResolvedValueOnce({})
                .mockRejectedValueOnce(new Error('boom'))
                .mockRejectedValueOnce(new Error('boom2'));

            await action();

            expect(mockAsanaClient.tasks.updateTask).toHaveBeenCalledTimes(3);
            expect(core.setFailed).toHaveBeenCalledTimes(1);
            expect(core.setFailed).toHaveBeenCalledWith('Failed to mark tasks complete: 3333, 4444');
        });
    });

    describe('action: check-pr-membership', () => {
        it('should output external=false for internal user', async () => {
            mockGetInput({ action: 'check-pr-membership' });
            // Use default payload where head.user.login matches base.repo.owner.login implies internal (adjust if logic differs)
            github.context.payload.pull_request.head.user.login = github.context.payload.pull_request.base.repo.owner.login;

            await action();

            expect(core.setOutput).toHaveBeenCalledWith('external', false);
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('should output external=true for external user', async () => {
            mockGetInput({ action: 'check-pr-membership' });
            github.context.payload.pull_request.head.user.login = 'external-contributor';

            await action();

            expect(core.setOutput).toHaveBeenCalledWith('external', true);
            expect(core.setFailed).not.toHaveBeenCalled();
        });
    });

    describe('action: add-asana-comment', () => {
        it('should add a pinned comment to linked Asana tasks', async () => {
            mockGetInput({
                action: 'add-asana-comment',
                'asana-pat': 'mock-asana-pat',
                'trigger-phrase': 'Fixes',
                'is-pinned': 'true',
            });
            github.context.payload.issue = undefined;

            await action();

            expect(mockAsanaClient.stories.createStoryForTask).toHaveBeenCalledTimes(1);
            expect(mockAsanaClient.stories.createStoryForTask).toHaveBeenCalledWith(
                expect.objectContaining({
                    data: expect.objectContaining({
                        text: `PR: ${mockGithubContextPayload.pull_request.html_url}`,
                        is_pinned: true,
                    }),
                }),
                '3333', // From 'Fixes' link
                {},
            );
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('should fail if any comment post fails but continue through remaining tasks', async () => {
            mockGetInput({
                action: 'add-asana-comment',
                'asana-pat': 'mock-asana-pat',
                'trigger-phrase': '',
                'is-pinned': 'true',
            });
            github.context.payload.issue = undefined;
            mockAsanaClient.stories.createStoryForTask
                .mockResolvedValueOnce(mockAsanaStory)
                .mockRejectedValueOnce(new Error('boom'))
                .mockResolvedValueOnce(mockAsanaStory);

            await action();

            expect(mockAsanaClient.stories.createStoryForTask).toHaveBeenCalledTimes(3);
            expect(core.setFailed).toHaveBeenCalledWith('Failed to post PR comments to tasks: 3333');
        });
    });

    describe('action: add-task-asana-project', () => {
        const taskIdsToAdd = 'task-abc, task-def';

        it('should add tasks to a project', async () => {
            mockGetInput({
                action: 'add-task-asana-project',
                'asana-pat': 'mock-asana-pat',
                'asana-project': mockAsanaProject,
                'asana-task-id': taskIdsToAdd,
                // No section
            });

            await action();

            expect(mockAsanaClient.tasks.addProjectForTask).toHaveBeenCalledTimes(2);
            expect(mockAsanaClient.tasks.addProjectForTask).toHaveBeenCalledWith(
                {
                    data: {
                        insert_after: null,
                        project: mockAsanaProject,
                    },
                },
                'task-abc',
                {},
            );
            expect(mockAsanaClient.tasks.addProjectForTask).toHaveBeenCalledWith(
                {
                    data: {
                        insert_after: null,
                        project: mockAsanaProject,
                    },
                },
                'task-def',
                {},
            );
            expect(mockAsanaClient.sections.addTaskForSection).not.toHaveBeenCalled();
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('should add tasks to a project section', async () => {
            mockGetInput({
                action: 'add-task-asana-project',
                'asana-pat': 'mock-asana-pat',
                'asana-project': mockAsanaProject,
                'asana-section': mockAsanaSection,
                'asana-task-id': taskIdsToAdd,
            });

            await action();

            expect(mockAsanaClient.tasks.addProjectForTask).toHaveBeenCalledTimes(2);
            expect(mockAsanaClient.tasks.addProjectForTask).toHaveBeenCalledWith(
                {
                    data: {
                        project: mockAsanaProject,
                        section: mockAsanaSection,
                    },
                },
                'task-abc',
                {},
            );
            expect(mockAsanaClient.tasks.addProjectForTask).toHaveBeenCalledWith(
                {
                    data: {
                        project: mockAsanaProject,
                        section: mockAsanaSection,
                    },
                },
                'task-def',
                {},
            );

            // No need for additional section calls since section is included in addProjectForTask
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('should fail if no task IDs are provided and PR body has no Asana URLs', async () => {
            github.context.payload.pull_request.body = 'This PR has no Asana links.';
            mockGetInput({
                action: 'add-task-asana-project',
                'asana-pat': 'mock-asana-pat',
                'asana-project': mockAsanaProject,
                'asana-task-id': ',', // Empty list
            });

            await action();

            expect(mockAsanaClient.tasks.addProjectForTask).not.toHaveBeenCalled();
            expect(core.setFailed).toHaveBeenCalledWith('No valid task IDs provided');
        });

        it('should fall back to PR body tasks when asana-task-id is omitted', async () => {
            github.context.payload.pull_request.body =
                'Task/Issue URL: https://app.asana.com/0/1111/2222\nTask/Issue URL: https://app.asana.com/0/1111/3333';
            mockGetInput({
                action: 'add-task-asana-project',
                'asana-pat': 'mock-asana-pat',
                'asana-project': mockAsanaProject,
                'trigger-phrase': 'Task/Issue URL:',
            });

            await action();

            expect(mockAsanaClient.tasks.addProjectForTask).toHaveBeenCalledTimes(2);
            expect(mockAsanaClient.tasks.addProjectForTask).toHaveBeenCalledWith(
                { data: { insert_after: null, project: mockAsanaProject } },
                '2222',
                {},
            );
            expect(mockAsanaClient.tasks.addProjectForTask).toHaveBeenCalledWith(
                { data: { insert_after: null, project: mockAsanaProject } },
                '3333',
                {},
            );
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('should fail if no task IDs are provided outside a pull request event', async () => {
            github.context.payload.pull_request = undefined;
            mockGetInput({
                action: 'add-task-asana-project',
                'asana-pat': 'mock-asana-pat',
                'asana-project': mockAsanaProject,
            });

            await action();

            expect(mockAsanaClient.tasks.addProjectForTask).not.toHaveBeenCalled();
            expect(core.setFailed).toHaveBeenCalledWith('No valid task IDs provided');
        });

        it('should fail aggregating tasks whose add call rejects while continuing the loop', async () => {
            mockGetInput({
                action: 'add-task-asana-project',
                'asana-pat': 'mock-asana-pat',
                'asana-project': mockAsanaProject,
                'asana-task-id': 'task-abc, task-def, task-ghi',
            });
            mockAsanaClient.tasks.addProjectForTask
                .mockResolvedValueOnce({})
                .mockRejectedValueOnce(new Error('boom'))
                .mockResolvedValueOnce({});

            await action();

            expect(mockAsanaClient.tasks.addProjectForTask).toHaveBeenCalledTimes(3);
            expect(core.setFailed).toHaveBeenCalledWith(`Failed to add the following tasks to project ${mockAsanaProject}: task-def`);
        });

        it('should skip tasks already in the section', async () => {
            mockGetInput({
                action: 'add-task-asana-project',
                'asana-pat': 'mock-asana-pat',
                'asana-project': mockAsanaProject,
                'asana-section': mockAsanaSection,
                'asana-task-id': 'task-abc, task-def, task-ghi',
            });
            const firstPage = asanaCollection([{ gid: 'task-abc' }], [{ gid: 'task-ghi' }]);
            mockAsanaClient.tasks.getTasksForSection.mockResolvedValueOnce(firstPage);

            await action();

            expect(mockAsanaClient.tasks.getTasksForSection).toHaveBeenCalledTimes(1);
            expect(mockAsanaClient.tasks.getTasksForSection).toHaveBeenCalledWith(mockAsanaSection, {
                completed_since: 'now',
                limit: 100,
            });
            expect(firstPage.nextPage).toHaveBeenCalledTimes(1);
            expect(mockAsanaClient.tasks.getTasksForProject).not.toHaveBeenCalled();
            expect(mockAsanaClient.tasks.addProjectForTask).toHaveBeenCalledTimes(1);
            expect(mockAsanaClient.tasks.addProjectForTask).toHaveBeenCalledWith(
                { data: { project: mockAsanaProject, section: mockAsanaSection } },
                'task-def',
                {},
            );
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('should move a task that is in the project but in another section', async () => {
            mockGetInput({
                action: 'add-task-asana-project',
                'asana-pat': 'mock-asana-pat',
                'asana-project': mockAsanaProject,
                'asana-section': mockAsanaSection,
                'asana-task-id': 'task-abc',
            });
            // task-abc is in the project, but the target section only holds another task
            mockAsanaClient.tasks.getTasksForSection.mockResolvedValueOnce(asanaCollection([{ gid: 'task-other' }]));

            await action();

            expect(mockAsanaClient.tasks.getTasksForProject).not.toHaveBeenCalled();
            expect(mockAsanaClient.tasks.addProjectForTask).toHaveBeenCalledWith(
                { data: { project: mockAsanaProject, section: mockAsanaSection } },
                'task-abc',
                {},
            );
        });

        it('should not fail when every task is already in the section', async () => {
            mockGetInput({
                action: 'add-task-asana-project',
                'asana-pat': 'mock-asana-pat',
                'asana-project': mockAsanaProject,
                'asana-section': mockAsanaSection,
                'asana-task-id': taskIdsToAdd,
            });
            mockAsanaClient.tasks.getTasksForSection.mockResolvedValueOnce(asanaCollection([{ gid: 'task-abc' }, { gid: 'task-def' }]));

            await action();

            expect(mockAsanaClient.tasks.addProjectForTask).not.toHaveBeenCalled();
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('should skip tasks already in the project when no section is given', async () => {
            mockGetInput({
                action: 'add-task-asana-project',
                'asana-pat': 'mock-asana-pat',
                'asana-project': mockAsanaProject,
                'asana-task-id': taskIdsToAdd,
            });
            mockAsanaClient.tasks.getTasksForProject.mockResolvedValueOnce(asanaCollection([{ gid: 'task-def' }]));

            await action();

            expect(mockAsanaClient.tasks.getTasksForProject).toHaveBeenCalledWith(mockAsanaProject, {
                completed_since: 'now',
                limit: 100,
            });
            expect(mockAsanaClient.tasks.addProjectForTask).toHaveBeenCalledTimes(1);
            expect(mockAsanaClient.tasks.addProjectForTask).toHaveBeenCalledWith(
                { data: { insert_after: null, project: mockAsanaProject } },
                'task-abc',
                {},
            );
        });

        it('should add every task when listing existing tasks fails', async () => {
            jest.spyOn(console, 'warn').mockImplementationOnce(() => {});
            mockGetInput({
                action: 'add-task-asana-project',
                'asana-pat': 'mock-asana-pat',
                'asana-project': mockAsanaProject,
                'asana-section': mockAsanaSection,
                'asana-task-id': taskIdsToAdd,
            });
            const firstPage = asanaCollection([{ gid: 'task-abc' }]);
            firstPage.nextPage.mockRejectedValueOnce(new Error('boom'));
            mockAsanaClient.tasks.getTasksForSection.mockResolvedValueOnce(firstPage);

            await action();

            expect(mockAsanaClient.tasks.addProjectForTask).toHaveBeenCalledTimes(2);
            expect(core.setFailed).not.toHaveBeenCalled();
        });
    });

    describe('action: update-task-custom-fields', () => {
        const taskIdsToUpdate = 'task-abc, task-def';

        it('should update custom fields without checking project membership', async () => {
            mockGetInput({
                action: 'update-task-custom-fields',
                'asana-pat': 'mock-asana-pat',
                'asana-task-id': 'task-abc',
                'asana-task-custom-fields': '{"1234567890":"option-gid"}',
            });

            await action();

            expect(mockAsanaClient.tasks.getTasksForSection).not.toHaveBeenCalled();
            expect(mockAsanaClient.tasks.getTasksForProject).not.toHaveBeenCalled();
            expect(mockAsanaClient.tasks.updateTask).toHaveBeenCalledTimes(1);
        });

        it('should update custom fields on each task', async () => {
            mockGetInput({
                action: 'update-task-custom-fields',
                'asana-pat': 'mock-asana-pat',
                'asana-task-id': taskIdsToUpdate,
                'asana-task-custom-fields': '{"1234567890":"option-gid"}',
            });

            await action();

            expect(mockAsanaClient.tasks.updateTask).toHaveBeenCalledTimes(2);
            expect(mockAsanaClient.tasks.updateTask).toHaveBeenCalledWith(
                { data: { custom_fields: { 1234567890: 'option-gid' } } },
                'task-abc',
                {},
            );
            expect(mockAsanaClient.tasks.updateTask).toHaveBeenCalledWith(
                { data: { custom_fields: { 1234567890: 'option-gid' } } },
                'task-def',
                {},
            );
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('should fail when JSON is invalid', async () => {
            mockGetInput({
                action: 'update-task-custom-fields',
                'asana-pat': 'mock-asana-pat',
                'asana-task-id': taskIdsToUpdate,
                'asana-task-custom-fields': 'not-json',
            });

            await action();

            expect(mockAsanaClient.tasks.updateTask).not.toHaveBeenCalled();
            expect(core.setFailed).toHaveBeenCalledWith('Invalid custom fields JSON: not-json');
        });

        it('should fail when JSON is not an object', async () => {
            mockGetInput({
                action: 'update-task-custom-fields',
                'asana-pat': 'mock-asana-pat',
                'asana-task-id': taskIdsToUpdate,
                'asana-task-custom-fields': '[]',
            });

            await action();

            expect(mockAsanaClient.tasks.updateTask).not.toHaveBeenCalled();
            expect(core.setFailed).toHaveBeenCalledWith('custom fields must be a JSON object');
        });

        it('should fail when no task IDs are provided', async () => {
            mockGetInput({
                action: 'update-task-custom-fields',
                'asana-pat': 'mock-asana-pat',
                'asana-task-id': ',',
                'asana-task-custom-fields': '{"1234567890":"option-gid"}',
            });

            await action();

            expect(mockAsanaClient.tasks.updateTask).not.toHaveBeenCalled();
            expect(core.setFailed).toHaveBeenCalledWith('No valid task IDs provided');
        });

        it('should abort the batch on first API failure and skip remaining tasks', async () => {
            mockGetInput({
                action: 'update-task-custom-fields',
                'asana-pat': 'mock-asana-pat',
                'asana-task-id': 'task-abc, task-def, task-ghi',
                'asana-task-custom-fields': '{"1234567890":"option-gid"}',
            });
            mockAsanaClient.tasks.updateTask
                .mockImplementationOnce(() => Promise.resolve({}))
                .mockImplementationOnce(() => Promise.reject(new Error('boom')));

            await action();

            expect(mockAsanaClient.tasks.updateTask).toHaveBeenCalledTimes(2);
            expect(mockAsanaClient.tasks.updateTask).toHaveBeenCalledWith(expect.anything(), 'task-abc', {});
            expect(mockAsanaClient.tasks.updateTask).toHaveBeenCalledWith(expect.anything(), 'task-def', {});
            expect(mockAsanaClient.tasks.updateTask).not.toHaveBeenCalledWith(expect.anything(), 'task-ghi', {});
            expect(core.setFailed).toHaveBeenCalledWith(
                'Error updating custom fields on task task-def: boom. Skipped remaining tasks: task-ghi.',
            );
        });
    });

    describe('action: update-asana-task-type-status', () => {
        it('should set a custom type and status in one exact request', async () => {
            mockGetInput({
                action: 'update-asana-task-type-status',
                'asana-pat': 'mock-asana-pat',
                'asana-task-id': 'task-abc',
                'asana-task-custom-type': 'type-gid',
                'asana-task-custom-type-status-option': 'status-gid',
            });

            await action();

            expect(mockAsanaClient.tasks.updateTask).toHaveBeenCalledWith(
                {
                    data: {
                        resource_subtype: 'custom',
                        custom_type: 'type-gid',
                        custom_type_status_option: 'status-gid',
                    },
                },
                'task-abc',
                {},
            );
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('should set only the status when no custom type is provided', async () => {
            mockGetInput({
                action: 'update-asana-task-type-status',
                'asana-pat': 'mock-asana-pat',
                'asana-task-id': 'task-abc',
                'asana-task-custom-type-status-option': 'status-gid',
            });

            await action();

            expect(mockAsanaClient.tasks.updateTask).toHaveBeenCalledWith(
                { data: { custom_type_status_option: 'status-gid' } },
                'task-abc',
                {},
            );
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('should fail when the status is missing', async () => {
            mockGetInput({
                action: 'update-asana-task-type-status',
                'asana-pat': 'mock-asana-pat',
                'asana-task-id': 'task-abc',
            });

            await action();

            expect(mockAsanaClient.tasks.updateTask).not.toHaveBeenCalled();
            expect(core.setFailed).toHaveBeenCalledWith('asana-task-custom-type-status-option is required');
        });

        it('should report an API rejection', async () => {
            mockGetInput({
                action: 'update-asana-task-type-status',
                'asana-pat': 'mock-asana-pat',
                'asana-task-id': 'task-abc',
                'asana-task-custom-type-status-option': 'status-gid',
            });
            mockAsanaClient.tasks.updateTask.mockRejectedValueOnce(new Error('boom'));

            await action();

            expect(mockAsanaClient.tasks.updateTask).toHaveBeenCalledTimes(1);
            expect(core.setFailed).toHaveBeenCalledWith('Error updating custom type/status on task task-abc: boom');
        });
    });

    describe('action: create-asana-pr-task', () => {
        it('should create an Asana task from a GitHub PR', async () => {
            mockGetInput({
                action: 'create-asana-pr-task',
                'asana-pat': 'mock-asana-pat',
                'asana-project': mockAsanaProject,
            });
            github.context.payload.issue = undefined; // Ensure PR context is used

            await action();

            expect(asana.TasksApi).toHaveBeenCalled();
            expect(mockAsanaClient.tasks.createTask).toHaveBeenCalledWith(
                expect.objectContaining({
                    data: expect.objectContaining({
                        name: `Community Pull Request: ${mockGithubContextPayload.pull_request.title}`,
                        notes: `Description: ${mockGithubContextPayload.pull_request.body}`,
                        projects: [mockAsanaProject],
                    }),
                }),
                {},
            );

            // Wait for promise chain
            await Promise.resolve();

            expect(mockAsanaClient.stories.createStoryForTask).toHaveBeenCalledWith(
                expect.objectContaining({
                    data: expect.objectContaining({
                        text: `Link to Pull Request: ${mockGithubContextPayload.pull_request.html_url}`,
                        is_pinned: true,
                    }),
                }),
                mockAsanaCreatedTask.data.gid,
                {},
            );
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('should fail if task creation rejects', async () => {
            mockGetInput({
                action: 'create-asana-pr-task',
                'asana-pat': 'mock-asana-pat',
                'asana-project': mockAsanaProject,
            });
            github.context.payload.issue = undefined;
            mockAsanaClient.tasks.createTask.mockRejectedValueOnce(new Error('boom'));

            await action();

            expect(mockAsanaClient.stories.createStoryForTask).not.toHaveBeenCalled();
            expect(core.setFailed).toHaveBeenCalledWith(
                `Failed to create Asana task: Community Pull Request: ${mockGithubContextPayload.pull_request.title}`,
            );
        });

        it('should fail if comment creation rejects after task is created', async () => {
            mockGetInput({
                action: 'create-asana-pr-task',
                'asana-pat': 'mock-asana-pat',
                'asana-project': mockAsanaProject,
            });
            github.context.payload.issue = undefined;
            mockAsanaClient.stories.createStoryForTask.mockRejectedValueOnce(new Error('boom'));

            await action();

            expect(mockAsanaClient.tasks.createTask).toHaveBeenCalled();
            expect(core.setFailed).toHaveBeenCalledWith(`Failed to post comment on Asana task ${mockAsanaCreatedTask.data.gid}`);
        });
    });

    describe('action: get-latest-repo-release', () => {
        const org = 'release-org';
        const repo = 'release-repo';

        it('should get the latest release tag and set output', async () => {
            mockGetInput({
                action: 'get-latest-repo-release',
                'github-pat': 'mock-github-pat',
                'github-org': org,
                'github-repository': repo,
            });
            mockOctokitRequest.mockResolvedValue(mockGithubRelease);

            await action();

            expect(Octokit).toHaveBeenCalledWith({ auth: 'mock-github-pat' });
            expect(mockOctokitRequest).toHaveBeenCalledWith(
                'GET /repos/{owner}/{repo}/releases/latest',
                expect.objectContaining({ owner: org, repo }),
            );
            expect(core.setOutput).toHaveBeenCalledWith('version', mockGithubRelease.data.tag_name);
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('should fail if the request fails', async () => {
            mockGetInput({
                action: 'get-latest-repo-release',
                'github-pat': 'mock-github-pat',
                'github-org': org,
                'github-repository': repo,
            });
            const error = new Error('Not Found');
            mockOctokitRequest.mockRejectedValue(error);

            await action();

            expect(mockOctokitRequest).toHaveBeenCalledWith(
                'GET /repos/{owner}/{repo}/releases/latest',
                expect.objectContaining({ owner: org, repo }),
            );
            expect(core.setOutput).not.toHaveBeenCalled();
            expect(core.setFailed).toHaveBeenCalledWith(`can't find latest version for ${repo}`);
        });
    });

    describe('action: create-asana-task', () => {
        const taskName = 'My New Asana Task';
        const taskDescription = 'Detailed description here.';

        it('should create a basic task in a project', async () => {
            mockGetInput({
                action: 'create-asana-task',
                'asana-pat': 'mock-asana-pat',
                'asana-project': mockAsanaProject,
                'asana-task-name': taskName,
                'asana-task-description': taskDescription,
            });

            await action();

            expect(mockAsanaClient.tasks.getTasksForSection).not.toHaveBeenCalled(); // No section provided
            expect(mockAsanaClient.tasks.createTask).toHaveBeenCalledWith(
                expect.objectContaining({
                    data: expect.objectContaining({
                        name: taskName,
                        notes: taskDescription,
                        projects: [mockAsanaProject],
                        tags: [],
                        followers: [],
                    }),
                }),
                {},
            );
            expect(core.setOutput).toHaveBeenCalledWith('taskId', mockAsanaCreatedTask.data.gid);
            expect(core.setOutput).toHaveBeenCalledWith('duplicate', false);
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('should create a task with tags, collaborators, assignee, and custom fields', async () => {
            const customFields = JSON.stringify({ 12345: 'field_value' });
            mockGetInput({
                action: 'create-asana-task',
                'asana-pat': 'mock-asana-pat',
                'asana-project': mockAsanaProject,
                'asana-task-name': taskName,
                'asana-task-description': taskDescription,
                'asana-tags': `${mockAsanaTagId}, tag-xyz`,
                'asana-collaborators': `${mockAsanaCollaboratorId}, collab-abc`,
                'asana-task-assignee': mockAsanaUserId,
                'asana-task-custom-fields': customFields,
            });

            await action();

            expect(mockAsanaClient.tasks.createTask).toHaveBeenCalledWith(
                expect.objectContaining({
                    data: expect.objectContaining({
                        name: taskName,
                        notes: taskDescription,
                        projects: [mockAsanaProject],
                        tags: [mockAsanaTagId, 'tag-xyz'],
                        followers: [mockAsanaCollaboratorId, 'collab-abc'],
                        assignee: mockAsanaUserId,
                        custom_fields: { 12345: 'field_value' },
                    }),
                }),
                {},
            );
            expect(core.setOutput).toHaveBeenCalledWith('taskId', mockAsanaCreatedTask.data.gid);
            expect(core.setOutput).toHaveBeenCalledWith('duplicate', false);
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('should create a task in a specific section if no duplicate exists', async () => {
            mockGetInput({
                action: 'create-asana-task',
                'asana-pat': 'mock-asana-pat',
                'asana-project': mockAsanaProject,
                'asana-section': mockAsanaSection,
                'asana-task-name': taskName,
                'asana-task-description': taskDescription,
            });
            // Ensure findTaskInSection returns no existing task
            mockAsanaClient.tasks.getTasksForSection.mockResolvedValue({ data: [] });

            await action();

            expect(mockAsanaClient.tasks.getTasksForSection).toHaveBeenCalledWith(mockAsanaSection);
            expect(mockAsanaClient.tasks.createTask).toHaveBeenCalledWith(
                expect.objectContaining({
                    data: expect.objectContaining({
                        name: taskName,
                        projects: [mockAsanaProject], // Projects still needed
                        memberships: [{ project: mockAsanaProject, section: mockAsanaSection }],
                    }),
                }),
                {},
            );
            expect(core.setOutput).toHaveBeenCalledWith('taskId', mockAsanaCreatedTask.data.gid);
            expect(core.setOutput).toHaveBeenCalledWith('duplicate', false);
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('should not create a task if a duplicate exists in the section', async () => {
            mockGetInput({
                action: 'create-asana-task',
                'asana-pat': 'mock-asana-pat',
                'asana-project': mockAsanaProject,
                'asana-section': mockAsanaSection,
                'asana-task-name': taskName, // Same name as existing
                'asana-task-description': taskDescription,
            });
            // Ensure findTaskInSection returns an existing task
            mockAsanaClient.tasks.getTasksForSection.mockResolvedValue({
                data: [{ name: taskName, gid: 'existing-123' }],
            });

            await action();

            expect(mockAsanaClient.tasks.getTasksForSection).toHaveBeenCalledWith(mockAsanaSection);
            expect(mockAsanaClient.tasks.createTask).not.toHaveBeenCalled();
            expect(core.setOutput).toHaveBeenCalledWith('taskId', 'existing-123');
            expect(core.setOutput).toHaveBeenCalledWith('duplicate', true);
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('should fail if the createTask API call rejects', async () => {
            mockGetInput({
                action: 'create-asana-task',
                'asana-pat': 'mock-asana-pat',
                'asana-project': mockAsanaProject,
                'asana-task-name': taskName,
                'asana-task-description': taskDescription,
            });
            mockAsanaClient.tasks.createTask.mockRejectedValueOnce(new Error('boom'));

            await action();

            expect(mockAsanaClient.tasks.createTask).toHaveBeenCalled();
            expect(core.setFailed).toHaveBeenCalledWith(`Failed to create Asana task: ${taskName}`);
        });

        it('should fail if the section lookup rejects', async () => {
            mockGetInput({
                action: 'create-asana-task',
                'asana-pat': 'mock-asana-pat',
                'asana-project': mockAsanaProject,
                'asana-section': mockAsanaSection,
                'asana-task-name': taskName,
                'asana-task-description': taskDescription,
            });
            mockAsanaClient.tasks.getTasksForSection.mockRejectedValueOnce(new Error('boom'));

            await action();

            expect(mockAsanaClient.tasks.createTask).not.toHaveBeenCalled();
            expect(core.setFailed).toHaveBeenCalledWith(`Failed to create Asana task: ${taskName}`);
        });
    });

    describe('action: add-task-pr-description', () => {
        const org = 'pr-org';
        const repo = 'pr-repo';
        const prNumber = '99';
        const taskId = 'task-for-pr';

        it('should fetch PR body and prepend Asana task link', async () => {
            mockGetInput({
                action: 'add-task-pr-description',
                'github-pat': 'mock-github-pat',
                'github-org': org,
                'github-repository': repo,
                'github-pr': prNumber,
                'asana-project': mockAsanaProject,
                'asana-task-id': taskId,
            });
            // Mock the GET request first
            mockOctokitRequest.mockResolvedValueOnce(mockGithubPrData); // For GET
            // .mockResolvedValueOnce({}); // For PATCH (default is already this)

            await action();

            // Verify GET call
            expect(mockOctokitRequest).toHaveBeenCalledWith(
                'GET /repos/{owner}/{repo}/pulls/{pull_number}',
                expect.objectContaining({
                    owner: org,
                    repo,
                    pull_number: prNumber,
                }),
            );

            // Allow promises to resolve
            await Promise.resolve();

            // Verify PATCH call
            const expectedBody = `Asana: https://app.asana.com/0/${mockAsanaProject}/${taskId}/f \n\n ----- \n${mockGithubPrData.data.body}`;
            expect(mockOctokitRequest).toHaveBeenCalledWith(
                'PATCH /repos/{owner}/{repo}/pulls/{pull_number}',
                expect.objectContaining({
                    owner: org,
                    repo,
                    pull_number: prNumber,
                    body: expectedBody,
                }),
            );
            expect(core.setFailed).not.toHaveBeenCalled();
        });
    });

    describe('action: get-asana-user-id', () => {
        const ghUser = 'test-user';

        it('should get Asana user ID from map using input username', async () => {
            mockGetInput({
                action: 'get-asana-user-id',
                'github-pat': 'mock-github-pat',
                'github-username': ghUser,
            });
            // yaml.load already mocked to return mockUserMap

            await action();

            expect(mockOctokitRequest).toHaveBeenCalledWith(
                'GET /repos/{owner}/{repo}/contents/user_map.yml',
                expect.objectContaining({
                    owner: 'duckduckgo',
                    repo: 'internal-github-asana-utils',
                }),
            );
            expect(yaml.load).toHaveBeenCalled();
            expect(core.setOutput).toHaveBeenCalledWith('asanaUserId', mockUserMap[ghUser]);
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('should get Asana user ID from map using context username if input omitted', async () => {
            mockGetInput({
                action: 'get-asana-user-id',
                'github-pat': 'mock-github-pat',
                // No github-username input
            });
            // Context payload already has pull_request.user.login = 'test-user'

            await action();

            expect(mockOctokitRequest).toHaveBeenCalled();
            expect(yaml.load).toHaveBeenCalled();
            expect(core.setOutput).toHaveBeenCalledWith('asanaUserId', mockUserMap['test-user']);
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('should fail if user not found in map', async () => {
            const unknownUser = 'unknown-gh-user';
            mockGetInput({
                action: 'get-asana-user-id',
                'github-pat': 'mock-github-pat',
                'github-username': unknownUser,
            });

            await action();

            expect(mockOctokitRequest).toHaveBeenCalled();
            expect(yaml.load).toHaveBeenCalled();
            expect(core.setOutput).toHaveBeenCalledWith('userNotFound', 'true');
            expect(core.setOutput).not.toHaveBeenCalledWith('asanaUserId', expect.anything());
            expect(core.setFailed).toHaveBeenCalledWith(`User ${unknownUser} not found in user map`);
        });

        it('should fail if GitHub request fails', async () => {
            mockGetInput({
                action: 'get-asana-user-id',
                'github-pat': 'mock-github-pat',
                'github-username': 'test-user',
            });
            const error = new Error('API Error');
            mockOctokitRequest.mockRejectedValue(error);

            await action();

            expect(mockOctokitRequest).toHaveBeenCalled();
            expect(yaml.load).not.toHaveBeenCalled();
            expect(core.setOutput).not.toHaveBeenCalled(); // no userNotFound, so callers don't fall back
            expect(core.setFailed).toHaveBeenCalledWith(error);
        });
    });

    describe('trigger-phrase with several phrases', () => {
        const bothPhrases = 'Task/Issue URL:\nAsana:';
        const addedTaskIds = () => mockAsanaClient.tasks.addProjectForTask.mock.calls.map((call) => call[1]);

        const runAddProject = async (body, triggerPhrase) => {
            github.context.payload.pull_request.body = body;
            mockGetInput({
                action: 'add-task-asana-project',
                'asana-pat': 'mock-asana-pat',
                'asana-project': mockAsanaProject,
                'trigger-phrase': triggerPhrase,
            });
            await action();
        };

        it('finds a task linked only by Asana:', async () => {
            await runAddProject('Asana: https://app.asana.com/1/137249556945/project/1111/task/2222', bothPhrases);

            expect(addedTaskIds()).toEqual(['2222']);
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('finds a task linked only by Task/Issue URL:', async () => {
            await runAddProject('Task/Issue URL: https://app.asana.com/0/1111/2222/f', bothPhrases);

            expect(addedTaskIds()).toEqual(['2222']);
        });

        it('returns one id when both lines link the same task', async () => {
            await runAddProject(
                'Asana: https://app.asana.com/1/137249556945/project/1111/task/2222\nTask/Issue URL: https://app.asana.com/0/1111/2222/f',
                bothPhrases,
            );

            expect(addedTaskIds()).toEqual(['2222']);
        });

        it('returns both ids when the lines link different tasks', async () => {
            await runAddProject(
                'Asana: https://app.asana.com/0/1111/2222/f\nTask/Issue URL: https://app.asana.com/0/1111/3333/f',
                bothPhrases,
            );

            expect(addedTaskIds()).toEqual(['2222', '3333']);
        });

        it('ignores links after a phrase not in the list', async () => {
            await runAddProject('See https://app.asana.com/0/1111/2222/f', bothPhrases);

            expect(addedTaskIds()).toEqual([]);
            expect(core.setFailed).toHaveBeenCalledWith('No valid task IDs provided');
        });

        it('ignores blank lines and surrounding whitespace in the phrase list', async () => {
            await runAddProject('Asana: https://app.asana.com/0/1111/2222/f', '\n  Task/Issue URL:  \n\n Asana: \n');

            expect(addedTaskIds()).toEqual(['2222']);
        });

        it('matches a phrase literally rather than as a regex', async () => {
            await runAddProject('Task-Issue URL: https://app.asana.com/0/1111/2222/f', 'Task.Issue URL:');

            expect(addedTaskIds()).toEqual([]);
        });

        it('dedupes a task linked twice under a single phrase', async () => {
            await runAddProject('Asana: https://app.asana.com/0/1111/2222/f\nAsana: https://app.asana.com/0/1111/2222/f', 'Asana:');

            expect(addedTaskIds()).toEqual(['2222']);
        });

        it('still matches Issue URL: inside a Task/Issue URL: line (privacy-review)', async () => {
            github.context.payload.pull_request.body = 'Task/Issue URL: https://app.asana.com/0/1111/2222/f';
            github.context.payload.issue = undefined;
            mockGetInput({ action: 'find-asana-task-id', 'trigger-phrase': 'Issue URL:\nAsana:' });

            await action();

            expect(core.setOutput).toHaveBeenCalledWith('asanaTaskId', '2222');
        });
    });

    describe('action: find-asana-task-id', () => {
        it('should find the first Asana task ID based on trigger phrase', async () => {
            mockGetInput({
                action: 'find-asana-task-id',
                'trigger-phrase': 'Closes', // Matches first link
            });
            github.context.payload.issue = undefined;

            await action();

            expect(core.setOutput).toHaveBeenCalledWith('asanaTaskId', '2222');
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('should find the first Asana task ID with project context', async () => {
            mockGetInput({
                action: 'find-asana-task-id',
                'trigger-phrase': 'Fixes', // Matches second link
            });
            github.context.payload.issue = undefined;

            await action();

            expect(core.setOutput).toHaveBeenCalledWith('asanaTaskId', '3333');
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('should fail if no task ID is found', async () => {
            mockGetInput({
                action: 'find-asana-task-id',
                'trigger-phrase': 'NonExistentPhrase',
            });
            github.context.payload.issue = undefined;

            await action();

            expect(core.setOutput).not.toHaveBeenCalled();
            expect(core.setFailed).toHaveBeenCalledWith(`Can't find an Asana task with the expected prefix`);
        });

        it('should use isTaskInProject when specified project differs from URL project', async () => {
            mockGetInput({
                action: 'find-asana-task-id',
                'trigger-phrase': 'Closes',
                'asana-project': '9999', // Different from URL project
            });
            github.context.payload.issue = undefined;
            github.context.payload.pull_request.body = 'This PR fixes bugs.\n\nCloses https://app.asana.com/0/1111/2222';

            // Mock task to be in the specified project
            mockAsanaClient.tasks.getTask.mockResolvedValueOnce({
                data: {
                    projects: [{ gid: '9999' }, { gid: '1111' }],
                },
            });

            await action();

            expect(mockAsanaClient.tasks.getTask).toHaveBeenCalledWith('2222', { opt_fields: 'projects.gid' });
            expect(core.setOutput).toHaveBeenCalledWith('asanaTaskId', '2222');
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('should fail when isTaskInProject returns false for the only found task', async () => {
            mockGetInput({
                action: 'find-asana-task-id',
                'trigger-phrase': 'Closes',
                'asana-project': '9999',
            });
            github.context.payload.issue = undefined;
            github.context.payload.pull_request.body = 'This PR fixes bugs.\n\nCloses https://app.asana.com/0/1111/2222';

            // Mock task to not be in the specified project
            mockAsanaClient.tasks.getTask.mockResolvedValueOnce({
                data: {
                    projects: [{ gid: '1111' }], // Only in project 1111, not 9999
                },
            });

            await action();

            expect(mockAsanaClient.tasks.getTask).toHaveBeenCalledWith('2222', { opt_fields: 'projects.gid' });
            expect(core.setOutput).not.toHaveBeenCalled();
            expect(core.setFailed).toHaveBeenCalledWith(`Can't find an Asana task with the expected prefix`);
        });

        it('should find first valid task when multiple tasks exist with mixed project membership', async () => {
            mockGetInput({
                action: 'find-asana-task-id',
                'trigger-phrase': 'Closes',
                'asana-project': '9999',
            });
            github.context.payload.issue = undefined;
            github.context.payload.pull_request.body =
                'This PR fixes bugs.\n\nCloses https://app.asana.com/0/1111/2222\nCloses https://app.asana.com/0/1111/3333';

            // Mock first task not in project, second task in project
            mockAsanaClient.tasks.getTask
                .mockResolvedValueOnce({
                    data: {
                        projects: [{ gid: '1111' }], // Task 2222 not in project 9999
                    },
                })
                .mockResolvedValueOnce({
                    data: {
                        projects: [{ gid: '9999' }, { gid: '1111' }], // Task 3333 is in project 9999
                    },
                });

            await action();

            expect(mockAsanaClient.tasks.getTask).toHaveBeenCalledTimes(2);
            expect(core.setOutput).toHaveBeenCalledWith('asanaTaskId', '3333'); // Should return first valid task
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('should find the task from issue.body on issue_comment events', async () => {
            mockGetInput({
                action: 'find-asana-task-id',
                'trigger-phrase': 'Closes',
            });
            // issue_comment payloads have no pull_request; the PR description
            // is on issue.body instead.
            github.context.payload.pull_request = undefined;
            github.context.payload.issue = {
                body: 'This PR fixes bugs.\n\nCloses https://app.asana.com/0/1111/2222',
            };

            await action();

            expect(core.setOutput).toHaveBeenCalledWith('asanaTaskId', '2222');
            expect(core.setFailed).not.toHaveBeenCalled();
        });
    });

    describe('action: build-mention-comment', () => {
        function reviewPayload(body) {
            return {
                review: { body, html_url: 'https://github.com/o/r/pull/1#pullrequestreview-9' },
                pull_request: { number: 1, html_url: 'https://github.com/o/r/pull/1' },
            };
        }

        it('emits shouldPost and an @-mention comment when a mapped user is tagged', async () => {
            mockGetInput({ action: 'build-mention-comment', 'user-map': '{"alice":"111"}' });
            github.context.eventName = 'pull_request_review';
            github.context.payload = reviewPayload('LGTM @Alice');

            await action();

            expect(core.setOutput).toHaveBeenCalledWith('shouldPost', 'true');
            expect(core.setOutput).toHaveBeenCalledWith('mentionComment', expect.stringContaining('<a data-asana-gid="111"/>'));
            expect(core.setOutput).toHaveBeenCalledWith('mentionComment', expect.stringContaining('has been mentioned in PR'));
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('does nothing when the mentioned user is not in the map', async () => {
            mockGetInput({ action: 'build-mention-comment', 'user-map': '{"alice":"111"}' });
            github.context.eventName = 'pull_request_review';
            github.context.payload = reviewPayload('cc @bob');

            await action();

            expect(core.setOutput).not.toHaveBeenCalled();
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('does nothing on an empty comment body', async () => {
            mockGetInput({ action: 'build-mention-comment', 'user-map': '{"alice":"111"}' });
            github.context.eventName = 'pull_request_review';
            github.context.payload = reviewPayload('   ');

            await action();

            expect(core.setOutput).not.toHaveBeenCalled();
        });

        it('does nothing with an empty user-map', async () => {
            mockGetInput({ action: 'build-mention-comment', 'user-map': '{}' });
            github.context.eventName = 'pull_request_review';
            github.context.payload = reviewPayload('LGTM @Alice');

            await action();

            expect(core.setOutput).not.toHaveBeenCalled();
        });

        it.each([
            ['null', 'null'],
            ['an array', '[1,2]'],
            ['unparseable JSON', 'not json'],
        ])('warns and does not crash when user-map is %s', async (_label, value) => {
            mockGetInput({ action: 'build-mention-comment', 'user-map': value });
            github.context.eventName = 'pull_request_review';
            github.context.payload = reviewPayload('LGTM @Alice');

            await action();

            expect(core.warning).toHaveBeenCalled();
            expect(core.setOutput).not.toHaveBeenCalled();
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('handles inline review comments (pull_request_review_comment)', async () => {
            mockGetInput({ action: 'build-mention-comment', 'user-map': '{"alice":"111"}' });
            github.context.eventName = 'pull_request_review_comment';
            github.context.payload = {
                comment: { body: 'nit @Alice', html_url: 'https://github.com/o/r/pull/1#discussion_r1' },
                pull_request: { number: 1, html_url: 'https://github.com/o/r/pull/1' },
            };

            await action();

            expect(core.setOutput).toHaveBeenCalledWith('shouldPost', 'true');
        });

        it('handles top-level PR comments (issue_comment)', async () => {
            mockGetInput({ action: 'build-mention-comment', 'user-map': '{"alice":"111"}' });
            github.context.eventName = 'issue_comment';
            github.context.payload = {
                comment: { body: 'hey @Alice', html_url: 'https://github.com/o/r/pull/1#issuecomment-1' },
                issue: { number: 1, pull_request: { url: 'https://api.github.com/repos/o/r/pulls/1' } },
            };

            await action();

            expect(core.setOutput).toHaveBeenCalledWith('shouldPost', 'true');
        });
    });

    describe('action: build-review-rerequest-comment', () => {
        const userMap = '{"alice":"111","bob":"222"}';

        function reviewRequestedPayload(overrides = {}) {
            return {
                action: 'review_requested',
                requested_reviewer: { login: 'Alice' },
                sender: { login: 'bob' },
                pull_request: { number: 7, html_url: 'https://github.com/o/r/pull/7' },
                ...overrides,
            };
        }

        function mockReviews(...pages) {
            for (const page of pages) {
                mockOctokitRequest.mockResolvedValueOnce({ data: page });
            }
        }

        beforeEach(() => {
            mockGetInput({ action: 'build-review-rerequest-comment', 'user-map': userMap, 'github-pat': 'mock-github-pat' });
            github.context.eventName = 'pull_request';
            github.context.repo = { owner: 'o', repo: 'r' };
            github.context.payload = reviewRequestedPayload();
        });

        it('mentions only the reviewer when they have already reviewed', async () => {
            mockReviews([{ user: { login: 'alice' }, state: 'CHANGES_REQUESTED' }]);

            await action();

            expect(mockOctokitRequest).toHaveBeenCalledWith(
                'GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews',
                expect.objectContaining({ owner: 'o', repo: 'r', pull_number: 7 }),
            );
            expect(core.setOutput).toHaveBeenCalledWith('shouldPost', 'true');
            expect(core.setOutput).toHaveBeenCalledWith(
                'mentionComment',
                '<body><a data-asana-gid="111"/>, your review has been re-requested on <a href="https://github.com/o/r/pull/7">https://github.com/o/r/pull/7</a></body>',
            );
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('does nothing on a first review request', async () => {
            mockReviews([{ user: { login: 'carol' }, state: 'APPROVED' }]);

            await action();

            expect(core.setOutput).not.toHaveBeenCalled();
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('ignores pending (unsubmitted) reviews', async () => {
            mockReviews([{ user: { login: 'alice' }, state: 'PENDING' }]);

            await action();

            expect(core.setOutput).not.toHaveBeenCalled();
        });

        it('finds reviews on later pages', async () => {
            const fullPage = Array.from({ length: 100 }, () => ({ user: { login: 'carol' }, state: 'COMMENTED' }));
            mockReviews(fullPage, [{ user: { login: 'alice' }, state: 'COMMENTED' }]);

            await action();

            expect(mockOctokitRequest).toHaveBeenCalledTimes(2);
            expect(mockOctokitRequest).toHaveBeenLastCalledWith(
                'GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews',
                expect.objectContaining({ page: 2 }),
            );
            expect(core.setOutput).toHaveBeenCalledWith('shouldPost', 'true');
        });

        it('stops paging once the reviewer is found', async () => {
            const fullPage = Array.from({ length: 100 }, () => ({ user: { login: 'carol' }, state: 'COMMENTED' }));
            fullPage[0] = { user: { login: 'alice' }, state: 'APPROVED' };
            mockReviews(fullPage);

            await action();

            expect(mockOctokitRequest).toHaveBeenCalledTimes(1);
            expect(core.setOutput).toHaveBeenCalledWith('shouldPost', 'true');
        });

        it('does nothing when the reviewer is not in the map', async () => {
            github.context.payload = reviewRequestedPayload({ requested_reviewer: { login: 'carol' } });

            await action();

            expect(mockOctokitRequest).not.toHaveBeenCalled();
            expect(core.setOutput).not.toHaveBeenCalled();
        });

        it('does nothing for team review requests', async () => {
            github.context.payload = reviewRequestedPayload({ requested_reviewer: undefined, requested_team: { slug: 'team' } });

            await action();

            expect(mockOctokitRequest).not.toHaveBeenCalled();
            expect(core.setOutput).not.toHaveBeenCalled();
        });

        it('does nothing for other events', async () => {
            github.context.payload = reviewRequestedPayload({ action: 'opened' });

            await action();

            expect(mockOctokitRequest).not.toHaveBeenCalled();
            expect(core.setOutput).not.toHaveBeenCalled();
        });

        it('fails when the reviews cannot be listed', async () => {
            mockOctokitRequest.mockRejectedValueOnce(new Error('Bad credentials'));

            await action();

            expect(core.setFailed).toHaveBeenCalledWith('Failed to list reviews for PR #7: Bad credentials');
            expect(core.setOutput).not.toHaveBeenCalled();
        });
    });

    describe('action: find-asana-task-ids', () => {
        it('should find all Asana task IDs based on trigger phrase', async () => {
            mockGetInput({
                action: 'find-asana-task-ids',
                'trigger-phrase': '', // Match all
            });
            github.context.payload.issue = undefined;

            await action();

            expect(core.setOutput).toHaveBeenCalledWith('asanaTaskIds', '2222,3333,4444');
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('should find specific Asana task IDs based on trigger phrase', async () => {
            mockGetInput({
                action: 'find-asana-task-ids',
                'trigger-phrase': 'Fixes', // Matches only the second link
            });
            github.context.payload.issue = undefined;

            await action();

            expect(core.setOutput).toHaveBeenCalledWith('asanaTaskIds', '3333');
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('should fail if no task IDs are found', async () => {
            mockGetInput({
                action: 'find-asana-task-ids',
                'trigger-phrase': 'NonExistentPhrase',
            });
            github.context.payload.issue = undefined;

            await action();

            expect(core.setOutput).not.toHaveBeenCalled();
            expect(core.setFailed).toHaveBeenCalledWith(`Can't find any Asana tasks with the expected prefix`);
        });
    });

    describe('action: post-comment-asana-task', () => {
        const taskIds = 'task1, task2, task3';
        const comment = 'This is a test comment.';

        it('should post an unpinned comment to multiple tasks', async () => {
            mockGetInput({
                action: 'post-comment-asana-task',
                'asana-pat': 'mock-asana-pat',
                'asana-task-id': taskIds,
                'asana-task-comment': comment,
                'asana-task-comment-pinned': 'false', // or omitted
            });

            await action();

            expect(mockAsanaClient.stories.createStoryForTask).toHaveBeenCalledTimes(3);
            expect(mockAsanaClient.stories.createStoryForTask).toHaveBeenCalledWith(
                { data: { text: comment, is_pinned: false } },
                'task1',
                {},
            );
            expect(mockAsanaClient.stories.createStoryForTask).toHaveBeenCalledWith(
                { data: { text: comment, is_pinned: false } },
                'task2',
                {},
            );
            expect(mockAsanaClient.stories.createStoryForTask).toHaveBeenCalledWith(
                { data: { text: comment, is_pinned: false } },
                'task3',
                {},
            );
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('should post a pinned comment to multiple tasks', async () => {
            mockGetInput({
                action: 'post-comment-asana-task',
                'asana-pat': 'mock-asana-pat',
                'asana-task-id': taskIds,
                'asana-task-comment': comment,
                'asana-task-comment-pinned': 'true',
            });

            await action();

            expect(mockAsanaClient.stories.createStoryForTask).toHaveBeenCalledTimes(3);
            expect(mockAsanaClient.stories.createStoryForTask).toHaveBeenCalledWith(
                { data: { text: comment, is_pinned: true } },
                'task1',
                {},
            );
            expect(mockAsanaClient.stories.createStoryForTask).toHaveBeenCalledWith(
                { data: { text: comment, is_pinned: true } },
                'task2',
                {},
            );
            expect(mockAsanaClient.stories.createStoryForTask).toHaveBeenCalledWith(
                { data: { text: comment, is_pinned: true } },
                'task3',
                {},
            );
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('should post a pinned HTML comment with user mention', async () => {
            const htmlCommentWithMention = '<body><a data-asana-gid="123456789"/>@testuser</a>, please review this task.</body>';
            mockGetInput({
                action: 'post-comment-asana-task',
                'asana-pat': 'mock-asana-pat',
                'asana-task-id': 'single-task-id',
                'asana-task-comment': htmlCommentWithMention,
                'asana-task-comment-pinned': 'true',
                'asana-task-comment-is-html': 'true',
            });

            await action();

            expect(mockAsanaClient.stories.createStoryForTask).toHaveBeenCalledTimes(1);
            expect(mockAsanaClient.stories.createStoryForTask).toHaveBeenCalledWith(
                { data: { html_text: htmlCommentWithMention, is_pinned: true } },
                'single-task-id',
                {},
            );
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('should fail if no task IDs are provided', async () => {
            mockGetInput({
                action: 'post-comment-asana-task',
                'asana-pat': 'mock-asana-pat',
                'asana-task-id': '',
                'asana-task-comment': comment,
            });

            await action();

            expect(mockAsanaClient.stories.createStoryForTask).not.toHaveBeenCalled();
            expect(core.setFailed).toHaveBeenCalledWith('No valid task IDs provided');
        });

        it('should fail if any comment post fails', async () => {
            mockGetInput({
                action: 'post-comment-asana-task',
                'asana-pat': 'mock-asana-pat',
                'asana-task-id': taskIds,
                'asana-task-comment': comment,
            });
            // Mock one call to fail (resolve with null as per source code check)
            mockAsanaClient.stories.createStoryForTask
                .mockResolvedValueOnce(mockAsanaStory) // Success
                .mockResolvedValueOnce(null) // Failure!
                .mockResolvedValueOnce(mockAsanaStory); // Success

            await action();

            expect(mockAsanaClient.stories.createStoryForTask).toHaveBeenCalledTimes(3);
            expect(core.setFailed).toHaveBeenCalledWith('Failed to post comments to one or more Asana tasks');
        });
    });

    describe('action: send-mattermost-message', () => {
        const channelName = 'test-channel';
        const message = 'Hello Mattermost!';

        it('should send a message to the specified channel', async () => {
            mockGetInput({
                action: 'send-mattermost-message',
                'mattermost-token': 'mock-mm-token',
                'mattermost-channel-name': channelName,
                'mattermost-message': message,
                'mattermost-team-id': mockMattermostTeamId,
            });

            await action();

            expect(Client4).toHaveBeenCalled();
            expect(mockMattermostClientInstance.setUrl).toHaveBeenCalledWith('https://chat.duckduckgo.com');
            expect(mockMattermostClientInstance.setToken).toHaveBeenCalledWith('mock-mm-token');
            expect(mockMattermostClientInstance.getChannelByName).toHaveBeenCalledWith(mockMattermostTeamId, channelName);
            expect(mockMattermostClientInstance.createPost).toHaveBeenCalledWith({
                channel_id: mockMattermostChannel.id,
                message,
            });
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('should fail if the channel is not found', async () => {
            mockGetInput({
                action: 'send-mattermost-message',
                'mattermost-token': 'mock-mm-token',
                'mattermost-channel-name': channelName,
                'mattermost-message': message,
                'mattermost-team-id': mockMattermostTeamId,
            });
            mockMattermostClientInstance.getChannelByName.mockResolvedValue(null); // Channel not found

            await action();

            expect(mockMattermostClientInstance.getChannelByName).toHaveBeenCalledWith(mockMattermostTeamId, channelName);
            expect(mockMattermostClientInstance.createPost).not.toHaveBeenCalled();
            expect(core.setFailed).toHaveBeenCalledWith(`Channel "${channelName}" not found.`);
        });

        it('should fail if sending the message fails', async () => {
            mockGetInput({
                action: 'send-mattermost-message',
                'mattermost-token': 'mock-mm-token',
                'mattermost-channel-name': channelName,
                'mattermost-message': message,
                'mattermost-team-id': mockMattermostTeamId,
            });
            const error = new Error('MM API Error');
            mockMattermostClientInstance.createPost.mockRejectedValue(error);

            await action();

            expect(mockMattermostClientInstance.getChannelByName).toHaveBeenCalled();
            expect(mockMattermostClientInstance.createPost).toHaveBeenCalled();
            expect(core.setFailed).toHaveBeenCalledWith(`Error sending message`);
        });
    });

    describe('action: get-asana-task-permalink', () => {
        const taskId = 'task-to-link';

        it('should get the permalink for a task', async () => {
            mockGetInput({
                action: 'get-asana-task-permalink',
                'asana-pat': 'mock-asana-pat',
                'asana-task-id': taskId,
            });
            // Ensure getTask returns the mock task with a permalink in v3 API format
            mockAsanaClient.tasks.getTask.mockResolvedValue({
                data: {
                    ...mockAsanaTask,
                    gid: taskId, // Match requested ID
                    permalink_url: `https://app.asana.com/0/${mockAsanaProject}/${taskId}/f`,
                },
            });

            await action();

            expect(mockAsanaClient.tasks.getTask).toHaveBeenCalledWith(taskId);
            expect(core.setOutput).toHaveBeenCalledWith('asanaTaskPermalink', `https://app.asana.com/0/${mockAsanaProject}/${taskId}/f`);
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('should fail if getting the task fails', async () => {
            mockGetInput({
                action: 'get-asana-task-permalink',
                'asana-pat': 'mock-asana-pat',
                'asana-task-id': taskId,
            });
            const error = { value: { errors: [{ message: 'Not Found' }] } }; // Simulate Asana error structure
            mockAsanaClient.tasks.getTask.mockRejectedValue(error);

            await action();

            expect(mockAsanaClient.tasks.getTask).toHaveBeenCalledWith(taskId);
            expect(core.setOutput).not.toHaveBeenCalled();
            // Check that setFailed was called with a string containing the task ID and the stringified error
            expect(core.setFailed).toHaveBeenCalledWith(`Failed to retrieve task ${taskId}:`, JSON.stringify(error));
        });
    });

    describe('action: mark-asana-task-complete', () => {
        it('should mark a single Asana task as complete', async () => {
            mockGetInput({
                action: 'mark-asana-task-complete',
                'asana-pat': 'mock-asana-pat',
                'asana-task-id': 'task-123',
                'is-complete': 'true',
            });

            await action();

            expect(asana.TasksApi).toHaveBeenCalled();
            expect(mockAsanaClient.tasks.updateTask).toHaveBeenCalledTimes(1);
            expect(mockAsanaClient.tasks.updateTask).toHaveBeenCalledWith(
                {
                    data: {
                        completed: true,
                    },
                },
                'task-123',
                {},
            );
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('should mark a single Asana task as incomplete', async () => {
            mockGetInput({
                action: 'mark-asana-task-complete',
                'asana-pat': 'mock-asana-pat',
                'asana-task-id': 'task-456',
                'is-complete': 'false',
            });

            await action();

            expect(asana.TasksApi).toHaveBeenCalled();
            expect(mockAsanaClient.tasks.updateTask).toHaveBeenCalledTimes(1);
            expect(mockAsanaClient.tasks.updateTask).toHaveBeenCalledWith(
                {
                    data: {
                        completed: false,
                    },
                },
                'task-456',
                {},
            );
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('should default to incomplete when is-complete is omitted', async () => {
            mockGetInput({
                action: 'mark-asana-task-complete',
                'asana-pat': 'mock-asana-pat',
                'asana-task-id': 'task-789',
                // 'is-complete' omitted
            });

            await action();

            expect(asana.TasksApi).toHaveBeenCalled();
            expect(mockAsanaClient.tasks.updateTask).toHaveBeenCalledTimes(1);
            expect(mockAsanaClient.tasks.updateTask).toHaveBeenCalledWith(
                {
                    data: {
                        completed: false,
                    },
                },
                'task-789',
                {},
            );
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('should fail if the update rejects', async () => {
            mockGetInput({
                action: 'mark-asana-task-complete',
                'asana-pat': 'mock-asana-pat',
                'asana-task-id': 'task-999',
                'is-complete': 'true',
            });
            mockAsanaClient.tasks.updateTask.mockRejectedValueOnce(new Error('boom'));

            await action();

            expect(core.setFailed).toHaveBeenCalledWith('Error completing task task-999');
        });
    });

    describe('action: set-asana-custom-fields-from-diff', () => {
        const fieldGid = '1201111111111111';
        const optionA = '1209999999999991';
        const optionB = '1209999999999992';
        const baseInputs = {
            action: 'set-asana-custom-fields-from-diff',
            'asana-pat': 'mock-asana-pat',
            'github-pat': 'mock-github-pat',
            'github-org': 'test-owner',
            'github-repository': 'test-repo',
            'github-pr': '123',
            'trigger-phrase': 'Closes', // resolves to task 2222 from the PR body
        };

        it('should set the specific field value when the matching file changed (first match wins)', async () => {
            mockGetInput({
                ...baseInputs,
                'custom-field-map': JSON.stringify({
                    'config/feature-flags.json': { [fieldGid]: optionA },
                    '*': { [fieldGid]: optionB },
                }),
            });
            github.context.payload.issue = undefined;
            mockOctokitRequest.mockResolvedValueOnce({
                data: [{ filename: 'config/feature-flags.json' }, { filename: 'src/app.js' }],
            });

            await action();

            expect(mockOctokitRequest).toHaveBeenCalledWith(
                'GET /repos/{owner}/{repo}/pulls/{pull_number}/files',
                expect.objectContaining({ owner: 'test-owner', repo: 'test-repo', pull_number: '123' }),
            );
            // Specific pattern wins over the fallback for the same field GID
            expect(mockAsanaClient.tasks.updateTask).toHaveBeenCalledTimes(1);
            expect(mockAsanaClient.tasks.updateTask).toHaveBeenCalledWith({ data: { custom_fields: { [fieldGid]: optionA } } }, '2222', {});
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('should apply the fallback field value when no specific pattern matches', async () => {
            mockGetInput({
                ...baseInputs,
                'custom-field-map': JSON.stringify({
                    'config/feature-flags.json': { [fieldGid]: optionA },
                    '*': { [fieldGid]: optionB },
                }),
            });
            github.context.payload.issue = undefined;
            mockOctokitRequest.mockResolvedValueOnce({
                data: [{ filename: 'src/app.js' }, { filename: 'README.md' }],
            });

            await action();

            expect(mockAsanaClient.tasks.updateTask).toHaveBeenCalledTimes(1);
            expect(mockAsanaClient.tasks.updateTask).toHaveBeenCalledWith({ data: { custom_fields: { [fieldGid]: optionB } } }, '2222', {});
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('should merge a prefix-matched field and a different fallback field', async () => {
            const otherField = '1203333333333333';
            mockGetInput({
                ...baseInputs,
                'custom-field-map': JSON.stringify({
                    'src/*': { [fieldGid]: optionA },
                    '*': { [otherField]: 'fallback-value' },
                }),
            });
            github.context.payload.issue = undefined;
            mockOctokitRequest.mockResolvedValueOnce({
                data: [{ filename: 'src/db/migrations/001.sql' }],
            });

            await action();

            // src/* prefix matches the nested file and sets fieldGid; fallback fills the (different) otherField
            expect(mockAsanaClient.tasks.updateTask).toHaveBeenCalledTimes(1);
            expect(mockAsanaClient.tasks.updateTask).toHaveBeenCalledWith(
                { data: { custom_fields: { [fieldGid]: optionA, [otherField]: 'fallback-value' } } },
                '2222',
                {},
            );
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('should match a suffix pattern with a leading star', async () => {
            mockGetInput({
                ...baseInputs,
                'custom-field-map': JSON.stringify({ '*.sql': { [fieldGid]: optionA } }),
            });
            github.context.payload.issue = undefined;
            mockOctokitRequest.mockResolvedValueOnce({
                data: [{ filename: 'db/migrations/001.sql' }],
            });

            await action();

            expect(mockAsanaClient.tasks.updateTask).toHaveBeenCalledTimes(1);
            expect(mockAsanaClient.tasks.updateTask).toHaveBeenCalledWith({ data: { custom_fields: { [fieldGid]: optionA } } }, '2222', {});
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('should do nothing when no pattern matches and no fallback is provided', async () => {
            mockGetInput({
                ...baseInputs,
                'custom-field-map': JSON.stringify({ 'config/feature-flags.json': { [fieldGid]: optionA } }),
            });
            github.context.payload.issue = undefined;
            mockOctokitRequest.mockResolvedValueOnce({
                data: [{ filename: 'src/app.js' }],
            });

            await action();

            expect(mockAsanaClient.tasks.updateTask).not.toHaveBeenCalled();
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('should fail on invalid custom-field-map JSON', async () => {
            mockGetInput({
                ...baseInputs,
                'custom-field-map': '{not valid json',
            });
            github.context.payload.issue = undefined;

            await action();

            expect(mockAsanaClient.tasks.updateTask).not.toHaveBeenCalled();
            expect(core.setFailed).toHaveBeenCalledWith('Invalid custom-field-map JSON: {not valid json');
        });

        it('should fail when custom-field-map is not an object', async () => {
            mockGetInput({
                ...baseInputs,
                'custom-field-map': 'null',
            });
            github.context.payload.issue = undefined;

            await action();

            expect(mockAsanaClient.tasks.updateTask).not.toHaveBeenCalled();
            expect(core.setFailed).toHaveBeenCalledWith('custom-field-map must be a JSON object');
        });

        it('should fail when a custom-field-map pattern value is not an object', async () => {
            mockGetInput({
                ...baseInputs,
                'custom-field-map': JSON.stringify({ 'src/*': 'not-an-object' }),
            });
            github.context.payload.issue = undefined;

            await action();

            expect(mockAsanaClient.tasks.updateTask).not.toHaveBeenCalled();
            expect(core.setFailed).toHaveBeenCalledWith('custom-field-map entry for "src/*" must be a JSON object');
        });

        it('should update all linked tasks from the PR body', async () => {
            mockGetInput({
                ...baseInputs,
                'trigger-phrase': '',
                'custom-field-map': JSON.stringify({ '*': { [fieldGid]: optionB } }),
            });
            github.context.payload.issue = undefined;
            mockOctokitRequest.mockResolvedValueOnce({
                data: [{ filename: 'src/app.js' }],
            });

            await action();

            expect(mockAsanaClient.tasks.updateTask).toHaveBeenCalledTimes(3);
            expect(mockAsanaClient.tasks.updateTask).toHaveBeenCalledWith({ data: { custom_fields: { [fieldGid]: optionB } } }, '2222', {});
            expect(mockAsanaClient.tasks.updateTask).toHaveBeenCalledWith({ data: { custom_fields: { [fieldGid]: optionB } } }, '3333', {});
            expect(mockAsanaClient.tasks.updateTask).toHaveBeenCalledWith({ data: { custom_fields: { [fieldGid]: optionB } } }, '4444', {});
            expect(core.setFailed).not.toHaveBeenCalled();
        });

        it('should abort the batch on first API failure and skip remaining tasks', async () => {
            mockGetInput({
                ...baseInputs,
                'trigger-phrase': '',
                'custom-field-map': JSON.stringify({ '*': { [fieldGid]: optionB } }),
            });
            github.context.payload.issue = undefined;
            mockOctokitRequest.mockResolvedValueOnce({
                data: [{ filename: 'src/app.js' }],
            });
            mockAsanaClient.tasks.updateTask
                .mockImplementationOnce(() => Promise.resolve({}))
                .mockImplementationOnce(() => Promise.reject(new Error('boom')));

            await action();

            expect(mockAsanaClient.tasks.updateTask).toHaveBeenCalledTimes(2);
            expect(mockAsanaClient.tasks.updateTask).toHaveBeenCalledWith(expect.anything(), '2222', {});
            expect(mockAsanaClient.tasks.updateTask).toHaveBeenCalledWith(expect.anything(), '3333', {});
            expect(mockAsanaClient.tasks.updateTask).not.toHaveBeenCalledWith(expect.anything(), '4444', {});
            expect(core.setFailed).toHaveBeenCalledWith('Error updating custom fields on task 3333: boom. Skipped remaining tasks: 4444.');
        });
    });

    describe('Invalid Action', () => {
        it('should fail for an unknown action', async () => {
            const unknownAction = 'unknown-action-name';
            mockGetInput({ action: unknownAction });

            await action();

            expect(core.setFailed).toHaveBeenCalledWith(`unexpected action ${unknownAction}`);
        });
    });
});

describe('withAsanaRateLimit', () => {
    function rateLimitError(retryAfter) {
        return { status: 429, response: { headers: retryAfter === undefined ? {} : { 'retry-after': retryAfter } } };
    }

    beforeEach(() => {
        jest.spyOn(console, 'info').mockImplementation(() => {});
    });

    afterEach(() => {
        console.info.mockRestore();
    });

    it('retries on 429 after waiting for the Retry-After header', async () => {
        const callApi = jest.fn().mockRejectedValueOnce(rateLimitError('10')).mockResolvedValueOnce('ok');
        const wait = jest.fn().mockResolvedValue();

        await expect(withAsanaRateLimit(callApi, wait)('path', 'POST')).resolves.toBe('ok');

        expect(callApi).toHaveBeenCalledTimes(2);
        expect(callApi).toHaveBeenLastCalledWith('path', 'POST');
        expect(wait).toHaveBeenCalledTimes(1);
        expect(wait.mock.calls[0][0]).toBeGreaterThan(9000);
        expect(wait.mock.calls[0][0]).toBeLessThanOrEqual(10000);
    });

    it('waits 10 seconds when Retry-After is missing', async () => {
        const callApi = jest.fn().mockRejectedValueOnce(rateLimitError()).mockResolvedValueOnce('ok');
        const wait = jest.fn().mockResolvedValue();

        await withAsanaRateLimit(callApi, wait)();

        expect(wait.mock.calls[0][0]).toBeGreaterThan(9000);
    });

    it('waits at most 60 seconds per retry', async () => {
        const callApi = jest.fn().mockRejectedValueOnce(rateLimitError('300')).mockResolvedValueOnce('ok');
        const wait = jest.fn().mockResolvedValue();

        await withAsanaRateLimit(callApi, wait)();

        expect(wait.mock.calls[0][0]).toBeGreaterThan(59000);
        expect(wait.mock.calls[0][0]).toBeLessThanOrEqual(60000);
    });

    it('gives up after 5 retries', async () => {
        const error = rateLimitError('1');
        const callApi = jest.fn().mockRejectedValue(error);
        const wait = jest.fn().mockResolvedValue();

        await expect(withAsanaRateLimit(callApi, wait)()).rejects.toBe(error);

        expect(callApi).toHaveBeenCalledTimes(6);
    });

    it('does not retry other errors', async () => {
        const error = { status: 404 };
        const callApi = jest.fn().mockRejectedValue(error);
        const wait = jest.fn().mockResolvedValue();

        await expect(withAsanaRateLimit(callApi, wait)()).rejects.toBe(error);

        expect(callApi).toHaveBeenCalledTimes(1);
        expect(wait).not.toHaveBeenCalled();
    });

    it('spaces out back-to-back requests', async () => {
        const callApi = jest.fn().mockResolvedValue('ok');
        const wait = jest.fn().mockResolvedValue();
        const rateLimited = withAsanaRateLimit(callApi, wait);

        await rateLimited();
        await rateLimited();

        expect(callApi).toHaveBeenCalledTimes(2);
        expect(wait).toHaveBeenCalledTimes(1);
        expect(wait.mock.calls[0][0]).toBeGreaterThan(0);
        expect(wait.mock.calls[0][0]).toBeLessThanOrEqual(100);
    });
});
