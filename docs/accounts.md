# Accounts and sign-in

Agent Brain can serve several people, each with their own projects and brains. People sign in through [Clerk](https://clerk.com); Agent Brain remains the OAuth server that ChatGPT, Claude and other MCP clients connect to, so dynamic registration, client ID metadata documents, PKCE and `private_key_jwt` all keep working.

Without Clerk settings, an instance has a single owner who signs in with `OWNER_EMAIL` and `OWNER_PASSWORD` (see [self-hosting](self-hosting.md)).

## How it works

- The website's `/login` page and the OAuth consent page at `/authorize` show Clerk's sign-in. Once signed in, the browser sends a short-lived Clerk session token with the form; the server checks its signature against the instance's keys, its issuer, expiry and the `azp` origin (which must be `PUBLIC_URL`), then reads the person from Clerk's Backend API.
- Each Clerk user maps to one Agent Brain account. The account is found by Clerk user ID, then by verified primary email, and is otherwise created empty. Matching by email links an existing account (such as the original owner's) the first time that person signs in with Clerk, and keeps it linked if the instance ever moves to another Clerk instance.
- Every project, brain, image, OAuth grant, API key, website session and event subscription belongs to one account. There is no sharing between accounts.
- Using a project token or brain reference that belongs to another account gives a `forbidden` error that says so: an MCP tool error with code `forbidden`, or a 403 page on the website. Tokens and references that do not exist are still `not_found`.
- With Clerk configured, password sign-in is off.

## Website sessions

Each website sign-in lasts seven days. **Sign out** ends the current Agent Brain session. From [Browser sessions](website.md#browser-sessions), **End other sessions** keeps the current session and ends all other active website sessions for this account at the time you confirm. The count measures sign-ins, so one device can have several. Agent Brain does not need device details to count them.

The change takes effect on the next request. It cannot remove pages already loaded or saved copies. Existing OAuth connections and API keys keep working. If you use Clerk, these controls leave Clerk sessions active. A browser still signed in to Clerk can sign back in to Agent Brain. Manage Clerk sessions in Clerk.

## OAuth sessions

When an agent asks for several permissions, the sign-in page offers **All requested permissions** by default. Choose **Read only** for a reviewer, or **Read and write without closing tasks** for an editor. An editor can still change or delete individual documents and images. The choices always come from the permissions the agent requested.

Choose **Allow all projects** to grant those permissions across the account. For a narrower sign-in, select **Choose one project**. Only after you sign in will the site list your projects. Select an existing project and review the permissions, then choose **Allow this project** or **Deny**. If you have no projects yet, cancel and create one first. The selection expires with the original sign-in request.

A sign-in limited to one project covers its current and future tasks, including when the project starts empty. It cannot create other projects or use tasks outside the selected project, even with a direct reference. It can close tasks in that project only if you granted the close permission. Other accounts and your existing sign-ins are unaffected.

The token response reports the granted permissions in `scope`. Use `list_projects` to see which projects are available. A refresh can reduce permissions and keeps the same project limit. To add permissions or change projects, sign in again. For a selection of several projects, use a compatible client and an [API key](api-keys.md).

You can review permissions and end a single sign-in from [Connected agents](website.md#connected-agents) on the website. Disconnecting ends that grant and its renewals, even if a client refreshed since you opened the page. A newer, independent sign-in stays connected.

Each consent form accepts one decision. If you confirm access twice, only one response can return a code to the agent. If you deny access while sign-in is being checked, the pending check cannot grant access afterwards. The **Request expired** page also appears if the form was already answered. Check whether your agent connected before starting a new sign-in.

An agent receives an access token and a refresh token together. The server saves both in one database transaction. A sign-in code is single-use, even if the exchange fails. Start a new sign-in to get another code.

Refreshing rotates the refresh token. The server saves both replacements and retires the previous refresh token in one transaction. If the database rejects a write, the transaction rolls back and the old refresh token remains usable. If the client lost the response, the transaction may already have committed. In that case sign in again.

Clients should coordinate refreshes so only one is in progress for a grant. Reusing a rotated token revokes that grant, including any replacements. Independent sign-ins keep working. Revoking either token at `/revoke` also ends the grant.

Disconnecting a project-limited sign-in ends its private image transfers and [event subscriptions](events.md). Public image URLs are unchanged. For an all-project connection, callbacks stop when the client loses its last all-project read grant. A fresh sign-in cannot restore those subscriptions. To resume notifications, subscribe again with the last cursor the agent processed.

## Adding and removing people

Sign-up is by invitation only (Clerk's restricted sign-up mode). In the [Clerk dashboard](https://dashboard.clerk.com), open the Agent Brain application, then **Users → Create user** or **Invite**. The person signs in at the instance's address with their email; their account starts empty.

To remove someone, delete, ban or lock them in Clerk. Agent Brain re-checks each linked account with Clerk at most every 15 minutes, so their website sessions and agent connections stop working within that time. If Clerk cannot be reached, the last known status stands. Their data stays in Agent Brain; if the same email is invited again, the account is linked again.

## Setting it up

1. Create a Clerk application with email sign-in and set sign-up to **Restricted**. For a public domain, create its production instance and add the DNS records Clerk lists.
2. Set `CLERK_PUBLISHABLE_KEY` (`pk_live_...` or `pk_test_...`) and `CLERK_SECRET_KEY` (`sk_live_...` or `sk_test_...`) as secrets, never in the repository: environment variables in Docker, or the SSM parameters described in [infra/README.md](../infra/README.md) for the AWS deployment. Set both or neither.
3. Set `OWNER_EMAIL` to the email the owner uses in Clerk (and add that email in Clerk) so existing data is linked to them on first sign-in. Changing `OWNER_EMAIL` moves the existing owner account to the new address rather than starting an empty one. `OWNER_PASSWORD` is no longer used for sign-in once Clerk is on.

The sign-in pages load Clerk's browser SDK from the instance's Frontend API, with a Content Security Policy limited to Clerk's hosts. Every other page still has no JavaScript.
