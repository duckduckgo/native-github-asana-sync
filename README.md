# Github-Asana action

This action integrates asana with github.

### Prerequisites

- Asana account with the permission on the particular project you want to integrate with.
- For creating tasks in Asana, you must provide the Asana project where the issues will be added to.
- For adding PR link to Asana, you must provide the task url in the PR description.

## Required Inputs

### `asana-pat`

**Required** Your public access token of asana, you can find it in [asana docs](https://developers.asana.com/docs/#authentication-basics).

### `action`

**required** The action to be performed. Possible values are

- `create-asana-issue-task` to create a task based on the Github Issue
- `notify-pr-approved` to add a comment to the Asana task when the PR has been approved
- `notify-pr-merged` to complete the Asana task when a PR has been merged
- `check-pr-membership` checks the PR sender membership in the organisation that owns the repo
- `add-asana-comment` adds a comment to the Asana task with the link to the Pull Request
- `add-task-asana-project` adds a task to a project / section in Asana
- `create-asana-pr-task` to create a task in Asana based on the Github Pull Request
- `get-latest-repo-release` to find the latest release version of a Github Repository
- `create-asana-task` to create a task in Asana
- `add-task-pr-description` to add the Asana Task URL to a PR description
- `get-asana-user-id` to return the Asana User Id of a given Github actor
- `find-asana-task-id` searches in the PR description for an Asana Task, given a prefix
- `find-asana-task-ids` searches in the PR description for multiple Asana Tasks, given a prefix
- `post-comment-asana-task` to post a comment in an Asana task
- `build-mention-comment` to build an Asana @-mention comment from a PR review or comment
- `build-review-rerequest-comment` to build an Asana @-mention comment when a PR review is re-requested
- `send-mattermost-message` to send a message to a channel in Mattermost
- `get-asana-task-permalink` to get the permalink for a given Asana Task ID
- `mark-asana-task-complete` to mark an Asana task as complete or incomplete
- `update-task-custom-fields` to update custom field values on one or more existing Asana tasks
- `update-asana-task-type-status` to apply an Asana custom task type and/or type status to existing tasks
- `set-asana-custom-fields-from-diff` to set Asana custom field values on the PR's linked task(s) based on the files changed in the PR

### Create Asana task from Github Issue

When a Github Issue has been added, it will create an Asana task with the Issue title, description and link.

### `asana-project`

**Required** The Asana project ID where the new task will be added i.e ASANA PROJECT: https://app.asana.com/0/1174433894299346

#### Example Usage

```yaml
on:
    issues:
        types: [opened, reopened]

jobs:
    sync:
        runs-on: ubuntu-latest
        steps:
            - uses: duckduckgo/native-github-asana-sync@v1.1
              with:
                  asana-pat: 'Your PAT'
                  asana-project: 'Asana Project Id'
                  action: 'create-asana-issue-task'
```

### Comment on Asana task when PR has been reviewed

When a Pull Request has been reviewed, it will look for an Asana task in the PR description and comment on it.

### `trigger-phrase`

**Optional** Prefix before the task i.e ASANA TASK: https://app.asana.com/1/2/3/. Pass several prefixes one per line (e.g. `Asana:` and `Task/Issue URL:`) to accept any of them; each is matched literally and a task linked twice is returned once. If not provided, any Asana URL in the text will be matched.

#### Example Usage

```yaml
on:
    pull_request_review:
        types: [submitted]

jobs:
    pr-reviewed:
        if: github.event.review.state == 'approved'
        runs-on: ubuntu-latest
        steps:
            - name: Update Asana task -> PR approved
              uses: duckduckgo/native-github-asana-sync@v1.1
              with:
                  asana-pat: 'Your PAT'
                  trigger-phrase: 'Your Trigger Phrase'
                  action: 'notify-pr-approved'
```

### Complete Asana task when Github PR merged

When a Github Pull Request has been closed, it will look for an Asana task in the PR description and close it.

### `is-complete`

**optional** Close the Asana task after Github PR merged when set to `true`

#### Example Usage

```yaml
on:
    pull_request:
        types: [closed]

jobs:
    add-pr-merged-comment:
        runs-on: ubuntu-latest
        steps:
            - uses: duckduckgo/native-github-asana-sync@v1.1
              if: github.event.pull_request.merged
              with:
                  asana-pat: 'Your PAT'
                  trigger-phrase: 'Your Trigger Phrase'
                  action: 'notify-pr-merged'
                  is-complete: true
```

### Check membership of the PR author in the repo organisation

When a Github Pull Request has been opened, it will check if the sender is a member of the organisation.
This is one of the step of a bigger workflow, that process PRs differently depending if it's a community PR or not.
**Required** Prefix before the task i.e ASANA TASK: https://app.asana.com/1/2/3/.

### `github-pat`

**Required** Github public access token

#### Example Usage

```yaml
on:
    pull_request:
        types: [opened, reopened]

jobs:
    validate-pr:
        name: Validate Pull Request
        runs-on: ubuntu-latest
        outputs:
            output1: ${{ steps.step1.outputs.external }}
        steps:
            - name: Checking Pull Request sender membership
              id: step1
              uses: duckduckgo/native-github-asana-sync@v1.1
              with:
                  github-pat: 'Your Github PAT'
                  action: 'check-pr-membership'
```

### Comment on Asana task when PR has been opened

For PRs that are opened by members of the organisation, it will look for an Asana task in the PR description and comment on it with the PR link.

### `trigger-phrase`

**Optional** Prefix before the task i.e ASANA TASK: https://app.asana.com/1/2/3/. Pass several prefixes one per line (e.g. `Asana:` and `Task/Issue URL:`) to accept any of them; each is matched literally and a task linked twice is returned once. If not provided, any Asana URL in the text will be matched.

### `asana-project`

**optional** If provided, only Asana tasks in this specific project will be considered.

### `is-pinned`

**optional** Pinned the PR comment when set to `true`

#### Sample PR Description

``
Asana Task: https://app.asana.com/0/1/2

#### Example Usage

```yaml
on:
    pull_request:
        types: [opened, reopened]

jobs:
    sync:
        runs-on: ubuntu-latest
        steps:
            - name: Add comment in Asana task
              uses: duckduckgo/native-github-asana-sync@v1.1
              with:
                  asana-pat: 'Your PAT'
                  trigger-phrase: 'Your Trigger Phrase'
                  action: 'add-asana-comment'
```

### Add task(s) to an Asana project

Adds one or more tasks to an Asana project and section. The action will look for Asana task(s) in the PR description.

### `trigger-phrase`

**Optional** Prefix before the task i.e ASANA TASK: https://app.asana.com/1/2/3/. Pass several prefixes one per line (e.g. `Asana:` and `Task/Issue URL:`) to accept any of them; each is matched literally and a task linked twice is returned once. If not provided, any Asana URL in the text will be matched.

### `asana-project`

**Required** Id of the Asana project that the task will be added to. Task will be added to the top of the project.

### `asana-section`

**optional** Id of the Asana section in the Asana project. Task will be added to the top of the section.

#### Example Usage

```yaml
on:
    pull_request:
        types: [opened, reopened]

jobs:
    sync:
        runs-on: ubuntu-latest
        steps:
            - name: Add Asana task to Project
              uses: duckduckgo/native-github-asana-sync@v1.1
              with:
                  trigger-phrase: 'Your Trigger Phrase'
                  asana-project: 'Asana Project Id'
                  asana-section: 'Asana Section Id'
                  action: 'add-task-asana-project'
```

### Create Asana task from Github Pull Request

When a Github Pull Request has been added by a community contributor, it will create an Asana task with the Pull Request title, description and link.

### `asana-project`

**Required** The Asana project ID where the new task will be added i.e ASANA PROJECT: https://app.asana.com/0/1174433894299346

#### Example Usage

```yaml
on:
    issues:
        types: [opened, reopened]

jobs:
    sync:
        runs-on: ubuntu-latest
        steps:
            - name: Create Asana task in Asana Project
              uses: duckduckgo/native-github-asana-sync@v1.1
              with:
                  asana-project: 'Asana Project Id'
                  action: 'create-asana-pr-task'
```

### Find the lastest release version of a Github Repositoryu

Finds the latest release version of a Github Repository.

### `github-repository`

**Required** Repository to check for the latest version.

### `github-org`

**Required** Organisation that owns the Repository.

#### Example Usage

```yaml
on:
    workflow_dispatch:

jobs:
    find-latest-version:
        runs-on: ubuntu-latest
        outputs:
            version: ${{ steps.latest-release.outputs.version }}
        steps:
            - name: Find latest release of content scope scripts
              id: latest-release
              uses: duckduckgo/native-github-asana-sync@v1.1
              with:
                  github-pat: 'Your Github PAT'
                  github-repository: 'Github Repository'
                  github-org: 'Github Organisation'
                  action: 'get-latest-repo-release'
```

### Create Asana task

Creates an Asana task with the properties defined below.

### `asana-project`

**Required** The Asana project ID where the new task will be added i.e ASANA PROJECT: https://app.asana.com/0/1174433894299346

### `asana-section`

The Asana section ID in the Asana Project

### `asana-task-name`

**Required** Name of the Asana task

### `asana-task-description`

**Required** Description of the Asana task

### `asana-tags`

Comma-separated IDs of Asana tags to be added to the task i.e. https://app.asana.com/0/1208613272217946/

### `asana-task-custom-fields`

Asana task custom fields hash, encoded as a JSON string i.e. '{"XXXXX":"YYYYY"}'

- Note: you can retrieve the list of possible custom fields for a given project via the Asana API. i.e. https://app.asana.com/api/1.0/projects/69071770703008

### `asana-collaborators`

Comma-separated Asana user IDs to be added as collaborators to the task

### `asana-assignee`

GID of user to assign the task to

- Note: you can use https://app.asana.com/api/1.0/users/me to find your ID. Replace `me` with an email to find someone else's

#### Example Usage

```yaml
on:
    issues:
        types: [opened, reopened]

jobs:
    sync:
        runs-on: ubuntu-latest
        steps:
            - name: Create Asana task in Asana Project
              uses: duckduckgo/native-github-asana-sync@v1.1
              with:
                  asana-project: 'Asana Project Id'
                  asana-section: 'Asana Section Id'
                  asana-task-name: 'Asana Task Name'
                  asana-task-description: 'Asana Task Description'
                  asana-tag: 'Tag Id'
                  action: 'create-asana-task'
```

### Get Asana user ID

Returns Asana user ID for a provided Github username. This relies on a Github - Asana mapping as defined in https://github.com/duckduckgo/internal-github-asana-utils/blob/main/user_map.yml

### `github-pat`

**Required** Github public access token

### `github-username`

Github user to lookup; PR author by default

#### Example Usage

```yaml
on:
    pull_request:
        types: [labeled]

jobs:
    test-job:
        runs-on: ubuntu-latest
        steps:
            - name: Get PR author Asana ID
              uses: ./actions
              id: get-author-asana-id
              with:
                  github-pat: ${{ secrets.github_pat }}
                  action: 'get-asana-user-id'

            - name: Use Asana ID from above step
              with:
                  asana-collaborators: '${{ steps.get-author-asana-id.outputs.asanaUserId }}'
```

### Find Asana task Id in PR description

Searches for an Asana URL in the PR description, given a prefix. Returns the Asana Task Id if found.

### `trigger-phrase`

**Optional** Prefix before the task i.e ASANA TASK: https://app.asana.com/1/2/3/. Pass several prefixes one per line (e.g. `Asana:` and `Task/Issue URL:`) to accept any of them; each is matched literally and a task linked twice is returned once. If not provided, any Asana URL in the text will be matched.

#### Example Usage

```yaml
on:
    pull_request_review:
        types: [submitted]

jobs:
    test-job:
        runs-on: ubuntu-latest
        steps:
            - name: Find Asana Task in PR description
              uses: ./actions
              id: find-asana-task-id
              with:
                  action: 'find-asana-task-id'
                  trigger-phrase: 'Task/Issue URL:'

            - name: Use Asana Task ID from above step
              with:
                  asana-task-id: '${{ steps.find-asana-task-id.outputs.asanaTaskId }}'
```

### Find multiple Asana task Ids in PR description

Searches for Asana URLs in the PR description, given a prefix. Returns a comma-separated list of Asana Task Ids if found. The action will fail if no tasks are found.

### `trigger-phrase`

**Optional** Prefix before the task i.e ASANA TASK: https://app.asana.com/1/2/3/. Pass several prefixes one per line (e.g. `Asana:` and `Task/Issue URL:`) to accept any of them; each is matched literally and a task linked twice is returned once. If not provided, any Asana URL in the text will be matched.

#### Example Usage

```yaml
on:
    pull_request_review:
        types: [submitted]

jobs:
    test-job:
        runs-on: ubuntu-latest
        steps:
            - name: Find Asana Tasks in PR description
              uses: ./actions
              id: find-asana-task-ids
              with:
                  action: 'find-asana-task-ids'
                  trigger-phrase: 'Task/Issue URL:'

            - name: Use Asana Task IDs from above step
              with:
                  asana-task-id: '${{ steps.find-asana-task-ids.outputs.asanaTaskIds }}'
```

### Post comment in Asana task

Posts a comment in a given Asana Task

### `asana-pat`

**Required** Asana public access token

### `asana-task-id`

**Required** Id of the task(s) to write the comment on. Can be a single ID or a comma-separated list of IDs.

### `asana-task-comment`

**Required** Comment to be posted.

### `asana-task-comment-pinned`

**Required** Is the comment pinned or not.

### `asana-task-comment-is-html`

**Optional** Set to `true` if the comment is in HTML format, `false` for plain text. Defaults to `false` if not provided. When set to `true`, the comment will be posted as HTML, allowing for rich formatting including links, mentions, and other HTML elements supported by Asana.

#### Example Usage

```yaml
on:
    pull_request_review:
        types: [submitted]

jobs:
    test-job:
        runs-on: ubuntu-latest
        steps:
            - name: Add Approved Comment to Asana Task
              if: github.event.review.state == 'approved'
              uses: ./actions
              id: post-comment-pr-approved
              with:
                  action: 'post-comment-asana-task'
                  asana-pat: ${{ secrets.asana_pat }}
                  asana-task-id: ${{ steps.find-asana-task-id.outputs.asanaTaskId }}
                  asana-task-comment: 'PR: ${{ github.event.pull_request.html_url }} has been approved.'
                  asana-task-comment-pinned: true
                  asana-task-comment-is-html: false

            - name: Add HTML Comment with Mention to Asana Task
              uses: ./actions
              id: post-html-comment
              with:
                  action: 'post-comment-asana-task'
                  asana-pat: ${{ secrets.asana_pat }}
                  asana-task-id: ${{ steps.find-asana-task-id.outputs.asanaTaskId }}
                  asana-task-comment: '<body><a data-asana-gid="USER_GID_HERE"/>@username</a>, please review this <a href="${{ github.event.pull_request.html_url }}">PR</a>.</body>'
                  asana-task-comment-pinned: false
                  asana-task-comment-is-html: true
```

### Build @-mention comment

Inspects the triggering PR review or comment and, when it `@`-mentions a GitHub user present in `user-map`, builds an Asana HTML comment that `@`-mentions the corresponding Asana user (via `data-asana-gid`). Supports the `pull_request_review`, `pull_request_review_comment` and `issue_comment` events — the comment text and link are read from the event payload automatically.

It does not post anything itself; pair it with `find-asana-task-id` and `post-comment-asana-task` (with `asana-task-comment-is-html: true`).

### `user-map`

**Required** JSON string mapping GitHub logins to Asana user GIDs, e.g. `{"octocat":"1201234567890"}`. Only `@`-mentions of logins present in this map are forwarded; an empty map, a non-object value (`null`, array) or invalid JSON results in a warning and no output (it never fails the step).

#### Outputs

- `shouldPost` — set to `'true'` only when at least one mapped user was `@`-mentioned (unset otherwise).
- `mentionComment` — the HTML `html_text` body to post, when `shouldPost` is `'true'`.

#### Example Usage

```yaml
on:
    pull_request_review:
        types: [submitted]
    pull_request_review_comment:
        types: [created]
    issue_comment:
        types: [created]

jobs:
    test-job:
        runs-on: ubuntu-latest
        steps:
            - name: Find Asana task
              uses: ./actions
              id: find-asana-task-id
              with:
                  action: 'find-asana-task-id'
                  trigger-phrase: 'Task/Issue URL:'

            - name: Build @-mention comment
              uses: ./actions
              id: build-mention-comment
              with:
                  action: 'build-mention-comment'
                  user-map: ${{ vars.GH_USER_MAP }}

            - name: Post @-mention comment
              if: ${{ !cancelled() && steps.build-mention-comment.outputs.shouldPost == 'true' && steps.find-asana-task-id.outputs.asanaTaskId != '' }}
              uses: ./actions
              with:
                  action: 'post-comment-asana-task'
                  asana-pat: ${{ secrets.asana_pat }}
                  asana-task-id: ${{ steps.find-asana-task-id.outputs.asanaTaskId }}
                  asana-task-comment: ${{ steps.build-mention-comment.outputs.mentionComment }}
                  asana-task-comment-is-html: true
```

### Build re-requested review comment

On a `pull_request` `review_requested` event, builds an Asana HTML comment that `@`-mentions the requested reviewer when the review is a **re-request**, e.g. "@reviewer, your review has been re-requested on <PR link>". GitHub sends the same event for first requests and re-requests, so the request is treated as a re-request only when the reviewer has already submitted a review on the PR (pending, unsubmitted reviews don't count). Replying to an inline review thread also counts as a review, so someone who only replied to a thread is pinged the first time they're requested. First requests, team requests and reviewers missing from `user-map` produce no output. Only the reviewer is mentioned, so the person who re-requested the review doesn't get a notification.

Like `build-mention-comment`, it does not post anything itself; pair it with `find-asana-task-id` and `post-comment-asana-task` (with `asana-task-comment-is-html: true`).

### `github-pat`

**Required** Token used to list the PR's reviews. The workflow's `GITHUB_TOKEN` is enough.

### `user-map`

**Required** JSON string mapping GitHub logins to Asana user GIDs, e.g. `{"octocat":"1201234567890"}`. Parsed the same way as for `build-mention-comment`.

#### Outputs

- `shouldPost` — set to `'true'` only for a re-request of a mapped reviewer (unset otherwise).
- `mentionComment` — the HTML `html_text` body to post, when `shouldPost` is `'true'`.

#### Example Usage

The `pr-review-rerequest-notifications` composite action wires the three steps together. It is separate from `pr-review-notifications`, so repos opt in by adding a workflow like this:

```yaml
on:
    pull_request:
        types: [review_requested]

jobs:
    review-rerequested:
        runs-on: ubuntu-latest
        steps:
            - uses: actions/checkout@v4
              with:
                  repository: duckduckgo/native-github-asana-sync
                  path: native-github-asana-sync
            - uses: ./native-github-asana-sync/.github/actions/pr-review-rerequest-notifications
              with:
                  trigger-phrase: 'Task/Issue URL:'
                  asana_pat: ${{ secrets.asana_pat }}
                  user-map: ${{ vars.GH_USER_MAP }}
```

### Send a message in Mattermost

Sends a message to Mattermost

### `mattermost-token`

**Required** Token to use for the Mattermost connection.

### `mattermost-team-id`

**Required** Team ID to use for the Mattermost connection.

### `mattermost-message`

**Required** Message to send.

### `mattermost-channel-name`

**Required** Name of the channel to send the message to.

#### Example Usage

```yaml
on:
    pull_request_review:
        types: [submitted]

jobs:
    test-job:
        runs-on: ubuntu-latest
        steps:
            - name: Send test message
              id: send-test-message
              uses: duckduckgo/native-github-asana-sync@v1.5
              with:
                  mattermost-token: ${{ env.MM_AUTH_TOKEN }}
                  mattermost-team-id: ${{ env.MM_TEAM_ID }}
                  mattermost-channel-name: 'channel'
                  mattermost-message: ${{env.emoji_start}}'" Android Release ${{ env.APP_VERSION }} started by @${{ github.actor }}. https://github.com/duckduckgo/Android/actions/runs/${{ github.run_id }}
                  action: 'send-mattermost-message'
```

### Get permalink for a given Asana Task ID

Get permalink for a given Asana Task ID

### `asana-pat`

**Required** Asana public access token

### `asana-task-id`

**Required** Task gid for permalink

#### Example Usage

```yaml
on:
    pull_request_review:
        types: [submitted]

jobs:
    test-job:
        runs-on: ubuntu-latest
        steps:
            - name: Get permalink to Asana Task
              uses: ./actions
              id: get-task-permalink
              with:
                  action: 'get-asana-task-permalink'
                  asana-pat: ${{ secrets.asana_pat }}
                  asana-task-id: ${{ steps.find-asana-task-id.outputs.asanaTaskId }}
```

### Mark Asana task as complete or incomplete

Marks a specific Asana task as complete or incomplete.

### `asana-pat`

**Required** Asana public access token

### `asana-task-id`

**Required** ID of the Asana task to mark as complete or incomplete

### `is-complete`

**Optional** Set to `true` to mark the task as complete, `false` to mark as incomplete. Defaults to `false` if not provided.

#### Example Usage

```yaml
on:
    workflow_dispatch:
        inputs:
            task_id:
                description: 'Asana Task ID'
                required: true
            complete:
                description: 'Mark as complete (true/false)'
                required: false
                default: 'true'

jobs:
    mark-task:
        runs-on: ubuntu-latest
        steps:
            - name: Mark Asana task as complete
              uses: duckduckgo/native-github-asana-sync@v1.1
              with:
                  asana-pat: ${{ secrets.asana_pat }}
                  asana-task-id: ${{ github.event.inputs.task_id }}
                  is-complete: ${{ github.event.inputs.complete }}
                  action: 'mark-asana-task-complete'
```

### Update custom fields on an Asana task

Updates custom field values on one or more existing Asana tasks. Useful when a task should be tagged with metadata (release status, team, objective, etc.) after it's created or moved between projects.

### `asana-pat`

**Required** Asana public access token

### `asana-task-id`

**Required** ID of the Asana task to update. Can be a single ID or a comma-separated list of IDs — the same custom-field payload is applied to each task.

### `asana-task-custom-fields`

**Required** Custom field values, encoded as a JSON object string. The value must be a JSON **object** (hash) keyed by custom-field GID — this matches Asana's write format for `custom_fields` on the [update task endpoint](https://developers.asana.com/reference/updatetask). Asana's GET shape (the "array of objects" returned when reading a task) is _not_ accepted on writes.

The per-type value is:

- `enum` → the option GID (string)
- `multi_enum` → an array of option GIDs
- `text` → string
- `number` → number
- `people` → an array of user GIDs

Example payload combining several types:

```json
{
    "1214395894874538": "1214395894874539",
    "1210006359830485": ["1210006359830486", "1210006359830487"],
    "1206366040248299": 3,
    "1202953247086041": ["12345"]
}
```

> Note: you can retrieve custom-field GIDs and their enum option GIDs for a given project via the Asana API, i.e. `https://app.asana.com/api/1.0/projects/<project_gid>/custom_field_settings`.

If the JSON fails to parse, the action fails and no tasks are updated.

When multiple task IDs are provided and the Asana API rejects one update mid-batch, the action stops on the first failure: tasks earlier in the list keep the new values, the failing task and all subsequent tasks are left untouched, and `setFailed` reports which IDs were skipped. Asana has no batch rollback, so re-running the action after fixing the root cause is the way to land a uniform update.

#### Example Usage

```yaml
on:
    workflow_dispatch:

jobs:
    update-fields:
        runs-on: ubuntu-latest
        steps:
            - name: Update custom fields on Asana task
              uses: duckduckgo/native-github-asana-sync@v1.1
              with:
                  asana-pat: ${{ secrets.asana_pat }}
                  asana-task-id: '1212699261164265'
                  asana-task-custom-fields: '{"1214395894874538":"1214395894874539"}'
                  action: 'update-task-custom-fields'
```

### Set Asana custom fields based on the PR diff

Looks for Asana task(s) linked in the PR description and sets custom field values on them based on which files the Pull Request changed.

### `asana-pat`

**Required** Asana public access token

### `github-pat`

**Required** Github public access token

### `github-org`

**Required** Github organisation that owns the repository

### `github-repository`

**Required** Github repository name

### `github-pr`

**Required** Github Pull Request number

### `trigger-phrase`

**Optional** Prefix before the task i.e ASANA TASK: https://app.asana.com/1/2/3/. Pass several prefixes one per line (e.g. `Asana:` and `Task/Issue URL:`) to accept any of them; each is matched literally and a task linked twice is returned once. If not provided, any Asana URL in the text will be matched.

### `custom-field-map`

**Required** JSON string mapping file-path patterns to an Asana `custom_fields` hash (field GID -> value).

- Matches on changed file paths: an exact path, a trailing `*` for a prefix match (e.g., `features/*`), a leading `*` for a suffix match (e.g., `*.json`), or both for a substring match.
- For enum Asana fields the value is the option's GID; for text fields a string; for number fields a number.
- Because a custom field holds a single value, patterns are applied in **declaration order** and the first entry to set a given field GID wins (so list more specific rules first).
- The `"*"` fallback can be used if you want every linked task to always have the field set.

#### Example Usage

```yaml
on:
    pull_request:
        types: [closed]

jobs:
    asana-on-merge:
        if: github.event.pull_request.merged
        runs-on: ubuntu-latest
        steps:
            - name: Set Asana custom fields based on the diff
              uses: duckduckgo/native-github-asana-sync@v1.1
              with:
                  action: 'set-asana-custom-fields-from-diff'
                  asana-pat: ${{ secrets.asana_pat }}
                  github-pat: ${{ secrets.github_pat }}
                  github-org: ${{ github.repository_owner }}
                  github-repository: ${{ github.event.repository.name }}
                  github-pr: ${{ github.event.pull_request.number }}
                  trigger-phrase: 'Task/Issue URL:'
                  custom-field-map: >-
                      {
                        "features/unprotected-temporary.json": { "1201111111111111": "1209999999999991" },
                        "feature/content-blocking.json": { "1201111111111111": "1209999999999992" },
                        "*": { "1201111111111111": "1209999999999993" }
                      }

            - name: Complete linked Asana tasks
              uses: duckduckgo/native-github-asana-sync@v1.1
              with:
                  action: 'notify-pr-merged'
                  asana-pat: ${{ secrets.asana_pat }}
                  trigger-phrase: 'Task/Issue URL:'
                  is-complete: true
```

## Updating to a new release

Consumers pin this action in two ways, and a release bump has to update both.

Workflow steps reference the action directly, so the tag sits next to the repository name:

```yaml
- uses: duckduckgo/native-github-asana-sync@vX.Y.Z
```

The privacy review workflow checks the repository out instead, because `.github/actions/privacy-review` calls the action from a local `./native-github-asana-sync` path. The pin is the checkout `ref:`, on its own line:

```yaml
- uses: actions/checkout@v4
  with:
      ref: vX.Y.Z
      path: native-github-asana-sync
      repository: duckduckgo/native-github-asana-sync
```

After bumping, check that nothing still points at an older release. Any line this prints is a pin left to update, or a `ref:` belonging to another repository's checkout that you can ignore:

```bash
NEW=vX.Y.Z
grep -rnE 'native-github-asana-sync@v|ref: v[0-9]' .github | grep -v "$NEW"
```

## Contributing

### Building

Before pushing changes, ensure that you have the correct Node.js version and that dependencies are installed. Then, run the build command:

```bash
nvm use # or nvm install
npm ci
npm run build
```

This uses `@vercel/ncc` to compile the Node.js code into a single file along with all dependencies.

After building, commit the changes including the `dist` directory to ensure the action is ready to use.

More info: [Creating a JavaScript Action](https://docs.github.com/en/actions/creating-actions/creating-a-javascript-action#commit-tag-and-push-your-action-to-github)

### Testing

There are several test commands available:

#### Run all tests

```bash
npm test
```

#### Run tests with coverage report

```bash
npm run test:coverage
```

#### Run tests in watch mode

```bash
npm run test:watch
```

#### Check for lint and code formatting errors

```bash
npm run lint
```

#### Automatically fix lint and code formatting errors

```bash
npm run lint:fix
```
