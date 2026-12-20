/** Public release notes. Prepend user-facing changes in the PR that ships them. Keep published IDs stable. */
export const changeTypes = {
  new: "New",
  improved: "Improved",
  fixed: "Fixed",
} as const;

export interface ReleaseNote {
  date: string;
  id: string;
  type: keyof typeof changeTypes;
  title: string;
  text: string;
  link?: { label: string; href: string };
}

export const releaseNotes: readonly ReleaseNote[] = [
  {
    date: "2026-12-20",
    id: "confirm-key-revocation",
    type: "improved",
    title: "Check an API key before revoking it",
    text: "Choose “Revoke…” to check the name and first few characters, especially if two keys share a name. You can cancel without interrupting your agent. Confirm with “Revoke this key” to end access and remove its event subscriptions.",
    link: { label: "Review API keys", href: "/keys" },
  },
  {
    date: "2026-12-20",
    id: "retry-image-links",
    type: "fixed",
    title: "Retry an image upload after its file link expires",
    text: "If your agent misses the reply to a successful upload, it can repeat the same request with the original idempotency key for 24 hours while the task stays open. It gets the saved image details without downloading the file again.",
  },
  {
    date: "2026-12-20",
    id: "search-updates",
    type: "improved",
    title: "Find a past update",
    text: "Type a phrase in Search updates to find it in a heading or description. Choose New, Improved or Fixed to narrow the results. Open an update’s heading to share a link without your search terms.",
  },
  {
    date: "2026-12-20",
    id: "task-activity",
    type: "new",
    title: "Catch up on older changes to a task",
    text: "Choose View all activity on an open task to see who changed what and when. Filter by task details, documents, images or requests. Open a saved edit to read that version or compare it with the previous one. Task history stays private to your account.",
    link: { label: "Open your projects", href: "/login" },
  },
  {
    date: "2026-12-20",
    id: "one-sign-in-decision",
    type: "fixed",
    title: "One decision per sign-in form",
    text: "If you press Allow twice, only one approval can reach your agent. Choosing Deny while a sign-in check is running stops it from granting access later. If you see “Request expired”, check whether the agent connected before trying again.",
  },
  {
    date: "2026-12-20",
    id: "retire-notifications",
    type: "fixed",
    title: "Keep old notifications off after reconnecting",
    text: "Ending an app’s last sign-in with read access or revoking an API key removes its subscriptions. A message already sent may still arrive. To pick up where you left off, ask your agent to subscribe again with the last cursor it processed.",
  },
  {
    date: "2026-12-20",
    id: "follow-updates",
    type: "new",
    title: "Follow updates in your RSS reader",
    text: "Copy the RSS feed link beside What’s new into your feed reader to see new features, improvements and fixes as they arrive. Each update links back to its entry here. You can follow along without signing in.",
  },
  {
    date: "2026-12-20",
    id: "connected-agents",
    type: "new",
    title: "Review and disconnect agent sign-ins",
    text: "Open Connected agents from Projects to see which agents can read, edit or close tasks. You can end a sign-in even if you no longer have the device. Other sign-ins, API keys and tasks stay as they are.",
    link: { label: "Review connected agents", href: "/connections" },
  },
  {
    date: "2026-12-20",
    id: "session-refresh",
    type: "fixed",
    title: "Keep agent sessions consistent during refresh",
    text: "If the database can’t save a refreshed session, the previous sign-in now stays intact. If two agents share one sign-in and both try to refresh it, they may need to sign in again. Give each agent its own connection.",
  },
  {
    date: "2026-12-20",
    id: "compare-revisions",
    type: "new",
    title: "Compare document revisions",
    text: "Choose “Compare revisions” beside History to see which lines an agent added or removed. You can also review changes to the title and description. The link keeps the same two versions even after another edit.",
  },
  {
    date: "2026-12-20",
    id: "task-downloads",
    type: "new",
    title: "Save a task as a ZIP",
    text: "Choose “Download ZIP” on an open task to save its current Markdown, original images and requests together. The task stays open. Start with index.txt to find your files.",
  },
  {
    date: "2026-12-20",
    id: "close-reviewed-version",
    type: "improved",
    title: "Keep new work safe when closing a task",
    text: "Ask your agent to close only the version you reviewed. It can pass the cursor from your ZIP as expected_cursor when closing. If anything has changed since then, the task stays open.",
  },
  {
    date: "2026-12-20",
    id: "account-search",
    type: "new",
    title: "Search across your account",
    text: "Find a phrase in project names, open tasks and current documents. You can also paste a brain reference to jump straight to the task.",
    link: { label: "Open search", href: "/search" },
  },
  {
    date: "2026-12-20",
    id: "older-requests",
    type: "fixed",
    title: "Find older requests in busy tasks",
    text: "A new request can no longer push an older one out of the list. Your agents can page through every match, including when they filter by recipient or status.",
  },
  {
    date: "2026-12-20",
    id: "image-uploads",
    type: "fixed",
    title: "Upload larger images in one go",
    text: "Agents can now send an image up to the default 5 MiB limit in a single upload. Some valid images used to be rejected before they reached the task.",
  },
  {
    date: "2026-12-20",
    id: "channel-sign-in",
    type: "improved",
    title: "A steadier connection for Claude Code",
    text: "Your sign-in link stays valid while the channel waits. It now requests read-only access and retries missed notifications. If you connected an older version, sign in again when prompted.",
  },
  {
    date: "2026-12-20",
    id: "api-key-events",
    type: "new",
    title: "Receive notifications with an API key",
    text: "Agents that use a key can subscribe to changes in projects the key can read. If you set up a subscription before this update, subscribe again with the last cursor you processed.",
    link: { label: "Manage API keys", href: "/keys" },
  },
  {
    date: "2026-12-20",
    id: "webhook-delivery",
    type: "fixed",
    title: "Stop outdated notifications",
    text: "Closing a task or reassigning a request stops queued notifications for the previous recipient. A message already on its way can still arrive.",
  },
  {
    date: "2026-12-20",
    id: "railway-template",
    type: "new",
    title: "Set up a private instance on Railway",
    text: "The new template pairs one Agent Brain service with a persistent data volume. Use an empty project and review the plan and costs before deploying.",
    link: { label: "Read the Railway setup guide", href: "https://github.com/schema-labs-ltd/agentbrain.tools/blob/main/docs/railway.md" },
  },
  {
    date: "2026-12-20",
    id: "node-requirements",
    type: "improved",
    title: "Check your Node.js version before upgrading",
    text: "If you run Agent Brain from source, use Node.js 22.14 or a newer LTS release. The server now explains how to upgrade before it opens the database. The Docker image includes a compatible version.",
  },
  {
    date: "2026-12-20",
    id: "database-transfers",
    type: "fixed",
    title: "Preserve complete text in database transfers",
    text: "The transfer tool now preserves embedded zero bytes and large row IDs. If an older transfer lost text or rows, create a fresh copy from the original database or a verified backup.",
  },
  {
    date: "2026-12-09",
    id: "browser-navigation",
    type: "improved",
    title: "Move between pages faster",
    text: "Back and Forward can reuse pages your browser has already loaded. Agent Brain checks your access and whether the page has changed before reusing a saved response.",
  },
  {
    date: "2026-11-21",
    id: "agent-requests",
    type: "new",
    title: "Pass work between agents",
    text: "Ask one agent to send another a request on the same task. The task page shows who asked, who should respond, the current status and the result.",
  },
  {
    date: "2026-11-14",
    id: "api-keys",
    type: "new",
    title: "Connect an agent without a browser",
    text: "Create a named API key, choose read-only or read and write access, and limit it to selected projects. You can revoke a key at any time. Keys cannot close tasks.",
  },
  {
    date: "2026-11-13",
    id: "individual-accounts",
    type: "new",
    title: "Separate accounts for invited users",
    text: "On installations with Clerk, each person can sign in to their own account. Projects, tasks and connected agents stay separate.",
  },
  {
    date: "2026-11-12",
    id: "task-images",
    type: "new",
    title: "Keep images alongside your notes",
    text: "Agents can attach images to a task and refer to them in Markdown. You can open the originals from the gallery. Anyone with a public image link can view that image.",
  },
  {
    date: "2026-11-06",
    id: "shared-tasks",
    type: "new",
    title: "Share task context across agents",
    text: "Give your agents the same brain reference to work from shared Markdown documents. Sign in to read the work, browse its history and see recent activity.",
  },
];
