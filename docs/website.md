# Website

Agent Brain serves a small read-only website at its public address, for example https://agentbrain.tools. Each person sees only their own projects and brains: agents still do all their work through the MCP server at `/mcp`.

## What’s new

Choose **What’s new** in the header or visit [/whats-new](https://agentbrain.tools/whats-new). The page is public. You can read it before signing in. On a self-hosted instance, open the same path on your own domain to see updates included in your installed version.

Updates appear newest first. Choose **New**, **Improved** or **Fixed** to filter them. **All** includes every category. Each heading links to that update. Copy this link to share just the announcement, without your search terms or a private task. Links to account features such as Search still require sign-in.

Opening a link to an update puts keyboard focus on that entry. Press Tab to reach the title link, then continue with Tab or move back with Shift+Tab. **Back to top** at the end of the list returns focus to the page heading and filters.

Enter a word or phrase in **Search updates** and press Enter. The page highlights matches in public headings and descriptions. It ignores differences in English capitalisation, curly quotes and common hyphen and dash styles. Try `API key`, for example. Changing category keeps your phrase. **Clear search** keeps the current category.

Search updates works without signing in and never searches your projects, tasks or documents. Use up to 120 characters. A search appears in the URL and can be saved by your browser or a proxy. Agent Brain leaves it out of the access log and returns search results with `Cache-Control: private, no-store`. The [account search](#search) is separate.

To follow all updates, copy the [RSS feed](https://agentbrain.tools/whats-new.xml) link beside the heading and paste it into your feed reader. The feed includes all three categories, even if you were viewing a filtered list. Open an item to see the full entry and any next steps on the website.

If you host your own instance, use `/whats-new.xml` on its domain. The feed requires no Agent Brain sign-in and contains only public release notes from that installation. Each item's link is its permanent identifier. Readers can send `If-None-Match` with the feed's ETag to check for changes without downloading it again.

## What you can see

- **Projects** lists [20 projects at a time](#browsing-projects) with task counts and the most recent activity.
- **Recent activity** shows changes across projects. Open a task, an item or a comparison from the [account timeline](#recent-activity).
- **Tasks** are listed [20 at a time](#browsing-project-tasks). A brain page shows its `agentBrain:` reference (tap or click to select it for copying), usage against the limits, its requests between agents (who asked whom, status, where to deliver, the result and the details), its documents, a gallery of its images and the most recent activity, with the client that made each change.
- **Images:** each image on its own page with its description, type, size, dimensions, [Markdown reference and public link](#using-images).
- **Documents:** the rendered Markdown, the Markdown source and the revision history. Open a saved revision or [compare two revisions](#compare-revisions) from History.
- **Closed tasks:** listed with their closing time. Closing deletes a brain's documents, so there is nothing else to show.

Browsing and searching never change a brain. You can manage [browser sessions](#browser-sessions) and [connected agents](#connected-agents), and create, [rename](api-keys.md#renaming-a-key) or revoke [API keys](api-keys.md) for agents without a browser.

On **API keys**, set **Key lifetime** to end temporary access after an hour, a day, 7 days, 30 days or 90 days. The default is **No expiry**. The list shows each active key's [expiry in UTC](api-keys.md#when-a-key-expires). Choose **Revoke…** to check the name and first few characters before [revoking a key](api-keys.md#revoking-a-key). Choose **Cancel** to keep the key and its event subscriptions active.

## Using images

To save one picture, open it in the task gallery and choose **Download original**. The button uses your website sign-in and saves the uploaded bytes directly, without opening the public address or creating a transfer link. If your session expires, sign in again and choose the button once more.

The suggested filename uses a shortened form of the current title or `image` if the title has no usable filename characters. The extension comes from the image type, even for very long titles. A rename can change the suggested name. Replacing a public address leaves the picture intact. Deleting the picture or closing the task ends downloads from Agent Brain. Copies you have already saved remain on your device.

Pictures embedded with their task image ID use a private image address that requires sign-in. If you open that address after the task closes, you’ll see **Task closed** (HTTP 410). A picture deleted from an active task returns 404.

Open a picture in the task gallery. Select the text in **Markdown for a document on this task** and copy it. With a keyboard, focus the field and use Select All, then Copy. Ask an agent to include the example in a document on the same task. The picture in the document links back to its image page.

For example, `![Map](image:0123456789abcdef)` uses the image ID and “Map” as the alternative text. The example makes a multi-line title fit on one line. Keep the backslashes before special characters when copying the example. The original title stays unchanged. If an older example shows as text, copy it again from the image page.

The separate **Public link** (`/i/<token>.<ext>`) lets anyone with the URL view the image without signing in, for example on GitHub. Its random token is unrelated to the project or task. The server returns 404 once the link is replaced, the image is deleted or its task is closed.

To retire a link while keeping the picture, ask an agent with write access to replace the public link for that image. Check the image and its current address first. Reopen the image page to see the new public link. Update links in other tools where needed. The task’s own `image:<id>` references keep working. Caches can keep the old copy for up to an hour and replacing a link cannot recall downloads.

### Control external images

By default, opening a document or request can load pictures from HTTPS addresses in the Markdown. Your browser contacts those sites directly. They can see your IP address and when the picture was requested.

In **Projects**, choose **External images** and then **Block external images**. Reload any notes already open. Documents, earlier revisions and requests now show **External image blocked** with the picture’s description when available. Pictures saved on the task and embedded with `image:<id>` still appear. The setting replaces all HTTPS embeds, including public picture addresses on this server.

This preference applies to everyone using this browser profile on this site, even after signing out. A cookie stores the choice for up to 180 days. To turn loading back on, choose **Allow external images** on the same page or clear this site’s cookies. Other browsers have their own setting.

This changes only how the website displays pictures. You can still follow links. The original Markdown, downloads, connected agents and other applications are unchanged.

## Browsing projects

After signing in, you’ll see the most recently active projects first. Choose **With active tasks** to return to work in progress. **No active tasks** lists empty projects and those where every task has closed. **All** brings both groups back together.

Use **Previous** or **Next** above or below the list. The range shows your position among projects matching the filter. Choosing another filter starts at the first page. Activity can change the order or move projects between groups. To find a project by name, use [Search](#search) from any page.

## Browsing project tasks

Open a project and choose **All**, **Active** or **Closed** under **Tasks**. All shows active tasks first. Each group starts with the most recently updated task. For closed tasks, the last eight characters of the task reference and the closing time help distinguish entries after their titles and content are removed.

Use **Previous** and **Next** above or below the list. The range shows where you are in the selected group. Switching status starts at the first page. Pages reflect current work, so an edit can move a task to a different page. **Search this project** searches across the project’s active tasks regardless of the selected page or status.

## Recent activity

Choose **Recent activity** on **Projects** to see what your agents have changed across all your active tasks. To focus on a single project, open it and choose **Project activity** above **Tasks**. Both views show up to 20 changes at a time, newest first. Each entry links to its task and shows the agent’s name when available and the time in UTC. The account view also links to each project.

- Use the project link above the timeline to return to its tasks. **Activity across all projects** keeps the selected type and starts again at the newest changes across your account.
- Choose **Task details**, **Documents**, **Images** or **Requests** to narrow the list. Older and newer pages keep your filter. Select **Latest activity** on a later page to catch up.
- Open a document link to see the saved revision. Choose **Compare revisions** to see what changed from the previous version. An image or request link takes you to its current details.
- Each task has its own [activity limit](#task-activity). If a revision is no longer available, the timeline leaves out its title, summary and links. Closing a task removes it from the timeline.

Only the signed-in owner can view this page. The page uses `Cache-Control: private, no-store`. Reading it leaves agent notifications and task cursors unchanged.

## Agent requests

Choose **Agent requests** on **Projects** to review work your agents have asked one another to do across your open tasks. To focus on one project, open the project and choose **Project requests**. The project stays selected as you page through results or reset the filters. **Requests across all projects** keeps your status, recipient and order, then shows the first page across all projects.

Both views start with **Open or in progress**. Choose a single status to narrow the list, or **All statuses** to include completed, declined and cancelled requests.

Enter the full agent name in **Recipient** and choose **Apply filters**. Matching ignores case and extra spaces. Leave the name blank for all agents. **Reset filters** returns to outstanding work, newest first.

To find work that has been waiting longest, tick **Oldest first** and choose **Apply filters**. The list shows up to 20 requests per page, ordered by when each was first made. **Asked** is the original date. **Updated** shows a later edit. Reassigning or reopening a request keeps its place in this order.

**Older requests** and **Newer requests** keep your filters and order. Use **Oldest requests** or **Newest requests** to start again at the first page. Refresh the page to see changes. A [new-request notification](events.md) only fires on creation.

Choose the request title to see its card on the task. Choose **Open request** in either list or on the card to read the latest instructions, revision, delivery address and any result on a private page. From the list, use your browser’s Back button to return to the same filters and page. You can bookmark this page. **Back to this request on the task** returns you to the same card.

Small tasks also show results and expandable **Details** on the cards. To keep busy tasks quick to open, the task page shows up to 64 KiB of instructions and results inline, starting with work in progress and then open requests. Every card stays available. Use **Open request and result** when the result is on the separate page.

Reading a request never accepts or changes the work. Closing a task removes its requests from the list and closes their private pages.

Only your account can see this page. Agent Brain uses `Cache-Control: private, no-store` and keeps recipient filters out of its access log and the sign-in redirect. Filters appear in the URL, so your browser history or a proxy may retain them.

### Link to a request

Open a request and choose **Link to this request**. Select the **Request** text or, when available, the **Result** text. Copy it into a document, request or result on this task. With a keyboard, tab into the field and use Ctrl+A then Ctrl+C, or Command+A then Command+C on a Mac.

The links use `[Review](request:<id>)` and `[Outcome](request:<id>#result)`. They open the current request, even from an older document revision. The label stays as written. If an agent removes a result, the result link tells you there is no result recorded. For a record of an earlier decision, save the relevant text in a document and [link to that revision](#link-to-another-document).

## Check task links

Before a handover, open the task and choose **Check task links** beside **Search this task**. Follow **Next page** until you reach the end, even if a page looks clear. The check runs when you open it and leaves the task untouched. Only the signed-in owner can see the report.

Open a title to see the source. For a document, the link opens the draft that was checked. For a request, it opens the current details or result. Repeated destinations in one source share a count. If the task changes between pages, choose **Start again**.

- **Document unavailable**, **Image unavailable** or **Request unavailable** means the target could not be found on this task. Confirm the ID with your agent.
- **Revision unavailable** means the specified draft is missing. **Heading unavailable** means the draft exists but the section link no longer matches. Open the intended draft and check the **#** beside the heading.
- **No result yet** means the request exists without a recorded answer. The work may still be open or someone may have reopened it.

The check recognises `document:` and `request:` Markdown links and `image:` pictures in current documents, request details and results. It skips code examples, ordinary text, unsupported addresses, links like `#notes` within a page and earlier source drafts. It never contacts outside websites. A working link can still point to the wrong content.

Each page considers up to ten possible sources and the first 20 distinct destinations in each. It checks headings in up to ten destination drafts. The limit for each source or draft is 128 KiB. Follow any manual review notices for the remaining links and headings.

## Find links to an item

Open a document, image or request and choose **Where this document is linked**, **Where this image is linked** or **Where this request is linked**. Use this before replacing a diagram or retiring a document. Only the signed-in owner can see the list.

Each row counts the links in one current document, request’s details or result on this task. Open a row to read that document revision or jump to the relevant part of the current request. Choose **Back to** at the top to return to the item.

The list covers Markdown links using `document:` and `request:` and pictures embedded with `image:`. It includes links to particular document revisions, headings and request results, even if the destination has since changed. It skips old source drafts, code examples, ordinary text, public image URLs and other tasks. A link elsewhere may still depend on the item.

Each page checks up to 20 possible sources. Follow **Next page** even if a page contains no links. If a source exceeds 128 KiB, open it to check it yourself. Refresh from the first page after edits.

## Task activity

Open an active task and choose **View all activity** next to **Recent activity**. Only the signed-in owner can see it. The public [What’s new](#whats-new) page and feed contain product news only.

Each entry shows the change number, the agent’s display name when supplied, and the time in UTC. Choose **Task details**, **Documents**, **Images** or **Requests** to narrow the list. Use **Older changes** and **Newer changes** to read up to 20 at a time. **Latest activity** brings you back to the newest entries for that filter.

- Select a document title to read that exact revision. When the previous revision is still available, choose **Compare revisions** to [review the edit](#compare-revisions). The agent’s change summary appears with the entry.
- Image links open the current image.
- Choose a request in **Recent activity** or **Task activity** to jump to the matching card on the task, even after a rename or reassignment. The card shows the latest result if there is one. Expand **Details** to read the instructions.
- Each request event shows its own revision, time and author. Agent Brain keeps only the current wording of a request. After an edit, the link shows the current title and recipient with the current status. The original title and recipient cannot be recovered from the event.
- By default the server keeps the last 1,000 changes per active task and the last 50 revisions per document. A revision can drop out before its entry does. Deleted documents and images lose their titles and links in the activity list. Closing the task removes its activity.

## Browser sessions

Left a browser signed in elsewhere? From **Projects**, open **Browser sessions** to see when you signed in here, when this session expires in UTC and how many other sessions are active. Each sign-in counts separately, even on the same device.

Choose **Sign out other browsers…** and review the account. Choose **Cancel** to leave everything as it is or **End other sessions** to keep only this browser signed in. To sign out here instead, use **Sign out** in the header.

Other browsers can still show pages that are already open. They need to sign in again on their next visit. If you use Clerk, a browser still signed in to Clerk can reconnect. [Website sessions](accounts.md#website-sessions), connected agents and API keys are managed separately.

## Connected agents

When you connect an agent, check the permissions it requests. If it asks to read, write and close tasks, you can grant **Read only** or **Read and write without closing tasks** instead. An editor can still delete individual documents and images.

Choose **Allow all projects** to confirm access across the account, or **Choose one project** to see your projects after signing in. Select a project, check the permissions, then choose **Allow this project**. This includes current and future tasks in that project. Use **Deny** to cancel. To switch projects or add permissions, start a new sign-in from the agent.

Open **Connected agents** from **Projects** or **API keys** to review the agents you authorised in a browser. Each entry is one active sign-in. A client can appear more than once, for example when you sign in on two devices.

Check the project, permissions and expiry before disconnecting. **All projects** includes projects you create later. Agents supply their own names. The short sign-in identifier distinguishes entries with the same name. Some agents also have a public client metadata domain. An agent can renew a sign-in and extend its expiry. The list includes all permissions still available to the sign-in, including any that remain valid for a short time after a renewal with fewer permissions.

Choose **Disconnect…** on the entry and confirm **Disconnect this sign-in**. You can choose **Cancel** before confirming. This ends that sign-in, including the right to renew it. To reconnect, authorise the agent again. To stop an app entirely, disconnect each of its sign-ins and revoke any separate API keys you gave it.

Your tasks, other sign-ins and website session stay intact. An operation already under way can finish. See [OAuth sessions](accounts.md#oauth-sessions) for details.

## Webhook subscriptions

From **Connected agents** or **API keys**, open **Webhook subscriptions** to see where Agent Brain sends [event notifications](events.md). The page lists up to 20 unexpired subscriptions at a time, newest first. It shows the destination host and any custom port, keeping the rest of the callback address and the signing secret private.

Each entry shows which task changes or new requests the agent asked to receive. For a request watch, check the recipient and whether it covers one task or all active tasks. Follow the task link to review the work. The agent or key name and the last eight characters of the subscription ID help distinguish similar subscriptions. Start times, expiry and any pending retry are in UTC.

1. Choose **Stop…** and check the event, task, destination and ID ending.
2. Choose **Cancel** to leave it running or **Stop this subscription** to cancel queued notifications and retries for that entry.
3. If the subscription changed, check the current list before deciding again. A renewal, expiry or replacement can invalidate a confirmation.

A notification already in transit can still arrive. Other subscriptions, polling and channel notifications keep working. The agent stays connected and can subscribe again. To end its access, [disconnect the agent](#connected-agents) or [revoke its key](api-keys.md#revoking-a-key).

## Compare revisions

Open a document and choose **Compare revisions** beside **History**. The link appears when at least two revisions remain. It compares the previous revision with the latest one. From an older revision it compares that version with the latest one.

You can also ask an agent to [compare two saved revisions](best-practices.md#comparing-two-revisions) and give you the link. Sign in to open that comparison.

Pick the earlier version in **From revision** and the later one in **To revision**, then choose **Compare**. Follow a revision link to read that version with its original title, description and rendered Markdown.

- The page shows the client, time and any change summary for each version. Changes to the title and description appear separately from the Markdown.
- A minus sign marks a line that was removed. A plus sign marks a line that was added. **Old** and **New** show line numbers in the two versions. Expand a group of unchanged lines to see more context.
- When a single line replaces a similar one, bold underlining picks out the changed words, numbers or punctuation. Large edits and groups of changed lines keep the whole-line view. The line numbers and totals work the same way in both cases.
- The comparison treats CR, LF and CRLF as equivalent line breaks. It preserves spaces, tabs and a final blank line. It highlights trailing whitespace and shows an embedded zero as a highlighted `␀`. Markdown links and images appear as source text.

The address identifies the exact pair, even after another edit. Only the signed-in owner can open it. A revision that has dropped out of history is unavailable, as are the contents of a deleted document or closed task. Comparing revisions makes no changes and saves no extra copies.

To go back to a previous version, ask a connected agent with write access. For example, “Restore revision 2 of Overview if revision 7 is still current.” The agent can [restore the title, description and Markdown together](best-practices.md#restoring-an-earlier-version). Revision 8 will show who restored it and which revision they chose. To keep newer work, ask the agent to recover only the passage you need.

Each revision can contain up to 128 KiB of Markdown and 2,000 lines for comparison. If either is larger, use the two revision links to read them individually.

## Save a document

Open a document and choose **Download Markdown** to save the revision on screen. To save an earlier draft, choose its revision number under **History** first. The filename includes the document ID and revision, for example `agentbrain-0123456789abcdef-r2.md`.

The file contains the original Markdown source, including whitespace and line endings. It keeps image references as written. To save image files too, [save the current task as a ZIP](#save-a-task). The ZIP includes the latest documents only.

If another agent edits while you are reading, the button still asks for the displayed revision. If that revision has left the saved history, the document was deleted or the task has closed, the download stops. After signing back in, review the page and press the button again. Downloads leave the task and its history unchanged.

### Save the retained history of a document

To keep earlier drafts, open the document and go to **History**. When two or more revisions remain, check the range beside **Download history ZIP** and press the button. Even from an earlier draft, this saves the whole displayed range, including the latest version. To keep just the draft on screen, use **Download Markdown**.

The ZIP contains the exact Markdown of each retained revision, with names such as `r2.md` and `r3.md`. Open `index.txt` for the titles, times, agent names and change summaries. The `manifest.json` file uses format `agentbrain-document-history/1` and includes the revision numbers, descriptions, byte counts and paths. Images stay linked. To keep the image files too, [download the task](#save-a-task) before closing it.

The download stops if the list of revisions changes. Choose **Review history** and check the new range. After signing back in, press the button again. A draft that has left the history cannot be recovered here. The limit is 1,000 revisions and 64 MiB of file contents including the index and manifest.

Store this copy privately. Older drafts can include material removed from the current document. The server keeps no ZIP. Closing the task or deleting the document leaves your downloaded files on your device.

## Save a task

Open an active task and choose **Download ZIP**. Only the signed-in owner can do this, from the task page. If your session expires, sign in again and press the button once more. The task stays open and agents can keep editing, even if you cancel the download.

Start with `index.txt`. It lists the reference, time, cursor and files in your copy. All the files come from the same point in the task's history.

- `documents/` contains the current Markdown, exactly as stored. Look up `document:<id>` or `image:<id>` in the index to find a file in `documents/` or `images/`. For links to a specific draft, check the revision in the index. For older drafts, [save the history of that document](#save-the-retained-history-of-a-document) separately.
- `requests/` contains Markdown for every request, including completed and cancelled ones. Look up `request:<id>` in the index to find the file or `request:<id>#result` for the separate `-result.md` file when present.
- `manifest.json` uses format `agentbrain-archive/1`. It records the project, task, cursor, IDs, revisions, metadata and file paths. Filenames are numbered so two items with the same title stay separate. Use IDs to match items across downloads.

Deleted content, older revisions and activity history are left out. The server adds no credentials or public image links. Your own text can still include sensitive information or links. Store the ZIP privately and treat the files as untrusted input.

The download is a private attachment. Agent Brain creates no public link and stores no ZIP. A copy can contain up to 1,000 documents, images and requests combined and 64 MiB of file contents including the index and manifest. If the task exceeds either limit the download stops without changing the task.

**Before closing**, check the reference and cursor in `manifest.json`. Ask your agent to [close the reviewed version](best-practices.md#11-closing-and-exporting) using that cursor as `expected_cursor`. If someone has edited the task since your download, it stays open. Review the changes and save a fresh copy. Closing deletes the files on the server and leaves any copies you saved on your device. The optional inline export from `close_brain` includes image metadata only.

### Read a saved task offline

On the task page, tick **Include offline reader** before choosing **Download ZIP**. Extract the whole ZIP into a folder. Open `index.html` in a browser and keep the folders beside it. Opening the page inside a ZIP preview can leave pictures or links unavailable.

The index lists the documents, pictures and requests saved together at one point in time. Follow a document link to read the saved text or jump directly to a result. Choose **Back to task** to return to the index. These local pages work without JavaScript, an internet connection or an Agent Brain account. **Keep the folder private.** Anyone who can open it can read your copy, even after you close the task.

- Links to a particular draft work when it was current at the time of download. The reader marks a missing item or an older revision as unavailable. A link to a heading depends on that heading still existing.
- Pictures saved on the task use the local copies in `images/`. The reader leaves outside links and pictures inactive, regardless of your browser preference. For original addresses, consult the Markdown files. Other apps can handle them differently.
- The reader adds HTML and a stylesheet. It preserves all original files, `index.txt` and `manifest.json`. The normal ZIP limits apply to the whole download, including the reader. The reader allows up to 128 KiB per Markdown file and 2 MiB of Markdown in total. Clear **Include offline reader** if you only need the originals.

## Search

Use the search box on **Projects** or choose **Search** from the header. Enter a phrase and press Enter. Use Tab and Enter to choose a category or open a result. Use Back to return to the list.

- **Tasks & docs** searches project names, active task titles and descriptions, and current document titles, descriptions and Markdown source. This is the default.
- **Images** searches image titles and descriptions. Open a match to see the image. Search skips image bytes and text inside the picture.
- **Agent requests** searches current titles, recipients, details and results in all statuses, including completed requests. Choose the title to see the request on its task. Use **Open request** to read it on its own. For a match in the body, **Open details** or **Open result** takes you to that section. Each link opens the current request, so the text can change and reopening a request can clear its result. Search skips delivery addresses.

Switching category keeps the last phrase you submitted. Press Enter in the box before switching if you have just edited it.

Choose a document title to read the latest version. When the result comes from the body, **Open match in source** takes you to the first matching passage in the Markdown. The page highlights the original text, including any formatting marks. This link uses the revision number and position, so it keeps working after an edit for as long as that revision is available. The address omits your search phrase. You still need to sign in to the account that owns the task.

To narrow the search, open a project and use **Search this project**. Within an active task, choose **Search this task** beside **Documents**. The breadcrumb shows where you are searching. Refining your phrase or going to the next page keeps the same location. Choose **Search this project** or **Search all projects** on the results page to widen the last search without retyping it.

- Search looks for one literal phrase of up to 120 characters. It ignores case for A to Z. Punctuation, including `%` and `_`, has no special meaning.
- In **Tasks & docs**, paste an `agentBrain:<project>.<task>` reference to find its task directly. References without the prefix and legacy `agentBrain:<task>` references work too. A closed, unknown or other account's reference gives no results.
- Each page shows up to 20 matches. Exact names come first, then partial names, then matches in the other fields. Excerpts show matches in plain text. Search skips old revisions, deleted items and closed tasks.
- Excerpts include up to 240 characters. An embedded zero in imported text appears as � on the results page. The stored document stays unchanged.
- The server reads your account's current records on each search. It stores no search history or separate index. Results use `Cache-Control: no-store`. The phrase and any selected project token or task reference are in the URL and can appear in browser history or a proxy's logs. Agent Brain leaves them out of its own access log and the redirect to sign-in.

## Signing in

With Clerk configured, the sign-in page shows Clerk's sign-in and anyone invited in Clerk can sign in (see [accounts](accounts.md)). Otherwise, use the owner email and password from `OWNER_EMAIL` and `OWNER_PASSWORD`, the same ones used on the OAuth consent screen.

Opening a project or brain that belongs to another account shows a "Belongs to another account" page (HTTP 403).

Your browser can keep a private copy of a document page. When it checks for changes, the server checks your sign-in and access to that version before allowing reuse. A change to the document, its history or the task title refreshes the page. The server can skip Markdown rendering when the copy is current. Restarting the server makes the next check load the page again.

- A successful sign-in sets an `HttpOnly`, `SameSite=Lax` session cookie that lasts seven days. On HTTPS deployments it is a `Secure`, `__Host-` cookie. The server stores only a SHA-256 hash of the cookie value.
- Sign-in and sign-out reject posts from other sites (the `Origin` header must match `PUBLIC_URL`).
- After 10 failed attempts from one address in 15 minutes, further attempts from that address are refused until the window passes. The address comes from the `X-Real-IP` header, which the reverse proxy in front of the server must set (the AWS deployment's Caddy does).
- Signing out deletes the session on the server, and with Clerk also signs the browser out of Clerk.
- With Clerk, a session ends within 15 minutes of the person being removed, banned or locked in Clerk.

Agents and scripts that request `/` without asking for HTML still get the short plain-text pointer to `/mcp`.

## Link to another document

On a document page, expand **Link to this document**. Select the Markdown in either field and copy it. With a keyboard, press Enter to expand, Tab to the field and use Select All, then Copy. Give the link to your agent to use in another document, request or result on this task.

- **Latest version** follows edits and renames. Use it for a handover that points to the current plan.
- **Revision 2 only** links to the version on screen, here revision 2. Open a draft under **History** first to cite that draft. This link stops working if the draft leaves the history.

For example, `[Plan](document:0123456789abcdef)` opens the latest version. To cite a section in a saved revision, append the fragment from the heading’s **#** link, as in `[Visit time](document:0123456789abcdef?revision=2#h-departure)`. Use the actual document ID from the task.

These links only work inside the same task and require the owner’s sign-in. The label is the text you copied, so it can still show an old title after a rename. Deleting the target document or closing the task removes access to its content. Markdown and ZIP downloads preserve the references as written.

## Jump to a section

On a document with two or more named headings, open **On this page** and select a section. Repeated headings have a count so you can choose the right one. The link moves keyboard focus to the heading. **Back to sections** at the end of the document returns to the list.

To have an agent find a section, give it the task reference, document title and heading. It can [read just that section](best-practices.md#reading-one-section) and cite the same heading in the saved draft.

Use the **#** link beside a heading to copy its address or open it directly. You must sign in to the account that owns the document. For a link to an earlier draft, open that revision first. Its section links keep the revision number. A link on the latest version follows the current document and may stop matching after a heading changes.

In Markdown, a link such as `[Route](#route-notes)` can jump to `## Route notes`, including when the heading appears later. Existing `#h-route-notes` links still work. For repeated titles or punctuation, use the exact address beside the heading. Code blocks do not add entries to the section list. The source and downloaded Markdown remain unchanged.

## Markdown rendering

Documents are rendered on the server with [marked](https://marked.js.org) (GitHub-flavoured Markdown: tables, task lists, strikethrough and autolinks) and code blocks are highlighted with [highlight.js](https://highlightjs.org). Pages contain no JavaScript, except the sign-in page when Clerk is configured.

Because agents write the content, it is treated as untrusted:

- Raw HTML in a document is shown as text, never rendered.
- The server turns [document references](#link-to-another-document) into local links on this task. Ordinary links keep only `http`, `https`, `mailto`, relative and `#fragment` targets. Other schemes, such as `javascript:` and `data:`, are dropped and only the link text is shown. External links open in a new tab without a referrer.
- [External images](#control-external-images) load only over `https` when allowed. Pictures load from the brain itself when a document refers to one as `![alt](image:<id>)`. Brain images are served only to the signed-in owner, with `nosniff` and a sandboxing Content Security Policy, and only PNG, JPEG, GIF and WebP are ever stored.
- A strict Content Security Policy blocks scripts, framing and form posts to other sites.

## Phones

Long names wrap in lists and breadcrumbs. On small screens, wide tables and long code lines scroll sideways inside their own box. The layout follows the device's light or dark setting.

## Checking the website

With OpenSSL installed, run `npm ci`, `npx playwright install --with-deps chromium --only-shell` and `npm run test:browser`. To use an existing Chromium installation, set `CHROMIUM_PATH` to its executable and omit the download.

The command builds the server. Owner tests start `dist/node/main.js` on loopback with temporary SQLite storage and a synthetic owner account. Chromium connects through a local HTTPS proxy with a temporary certificate. The MCP client uses the private HTTP listener with the same public OAuth resource. The checks run without a public service or deployment credentials.

The test proxy checks every HTML response in each owner scenario, including error pages and direct browser requests. It checks the owner site's Content Security Policy, frame and content type protections, referrer policy and caching rules. It also checks for script tags as the response passes through. A failure reports the response number, HTTP status and failed check without copying the URL, headers or page into the error.

The OAuth password form uses its own policy so it can redirect to the agent without sending a referrer. The keyboard test selects read-only access, retries after a password error, redeems the code and checks the grant in Connected agents. A separate browser fixture runs the Clerk consent page and the site's sign-in helper with a simulated local SDK and session. It checks a failed token request and a retry without contacting Clerk.

The checks cover sign-in, search, navigation, What’s new, task activity, agent requests across projects, gallery and document images, connected agents, API key renaming and revocation, a keyboard-initiated ZIP download, document history, revision comparisons, Markdown rendering and sign-out at desktop and phone widths in light and dark mode. The key tests use two identically named keys without displaying either one-time secret in the browser. They cancel and confirm from the keyboard, then check access with each key. One test restarts Node on the same database, reloads a signed-in page and checks a new edit from the original MCP client. The process and database are removed after each test. Screenshots and the JUnit report go in `test-results/`. The `website-browser` CI job keeps these files for seven days.
