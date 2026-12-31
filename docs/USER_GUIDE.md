# User guide

[Project overview](../README.md) · [简体中文介绍](../README.zh-CN.md) · [Documentation index](./README.md)

## Domains and addresses

Open **Domains** or **Email addresses** from the sidebar. Each page starts with a table of the resources already saved for the Owner. Use the **Add domain** or **Add address** button for a dialog; edit an existing row from its accessible Edit pencil action. On Email addresses, Refresh reads the saved list and keeps the current table context. A failed read is shown as an error instead of an empty configuration.

Use Previous page and Next page to navigate the tables; changing search, sort, or filters returns to the first page.

Use the domain and state filters to narrow the table. The domain address count includes every non-deleted address, including disabled addresses. Selecting **View addresses** applies that domain as a real address-list filter. Deleted addresses are available through the explicit deleted-state filter and expose only the recovery and diagnostics actions that apply to a tombstone.

Both tables start with 10 rows per page. Use **Rows per page** in the footer to choose 10, 20, 50, or 100. Changing the size returns to the first page and keeps your search, filters, and sort order. Reloading the browser page restores the default size.

Use **Sync Cloudflare configuration** only when you want to discover eligible provider configuration and import identity records locally. It is separate from Refresh and does not modify remote routes. Sync results can be complete, partial, failed, or unknown; review the result and resource state before retrying a write.

If a domain status check times out or otherwise has an uncertain result, the page reads the saved state again and keeps that domain's Check action locked while the result remains unknown. Refresh after the provider state is available to clear the lock.

The address dialog previews the complete address and supports optional display name and signature settings. Confirm that its receiving rule is ready before using it for inbound mail. Sending requires an enabled address/domain and verified Resend sending configuration. The workspace keeps receiving lifecycle, sending permission, provider readiness, and route state separate.

Deleting an address first shows a read-only preview of its routing rules and catch-all behavior. Review the offered route policy before confirming. Historical mail and attachments remain available. Removing an exact rule does not block another external catch-all.

Unknown recipients are rejected by default for manually connected domains. Collection requires a verified catch-all targeting this Worker; newly synced catch-all domains can start with collection enabled. See [domain setup](./PREVIEW.md) and the [identity API](./API.md#managed-domains-and-addresses) for configuration and policy details.

On Domains, **Refresh all** checks every enrolled domain, including rows outside
search filters or the current page, with progress and a per-domain attention
summary. The visible, idle page reads saved states every minute and rechecks
provider health after five minutes; editing, hidden tabs, offline state, and
expired sessions pause automatic work. Closing the page leaves the normal
background schedule in place. Domain settings keep connection details collapsed;
information buttons explain routine options on hover, keyboard focus, or touch.
Current warnings and failures stay visible. After changing a catch-all in
Cloudflare, use Refresh all or Check status before enabling collection.

## Read and organize mail

- The inbox opens as a full-width list. Open a message and choose **Back to message list** to return to your place in the same view. On desktop, the layout button beside Refresh opens the reading pane. On a phone, use the actions at the bottom of a received message to reply or forward. Focused reading and standalone message links are also available.
- The folder heading shows totals for the current address scope when available. A filtered view shows a result count only when the server returns one. The dot and bold subject indicate unread mail. Initials are generated locally and do not verify the sender.
- At 1200 CSS pixels or wider, use the button at the bottom of the sidebar to collapse or expand it. At 901–1199 pixels, the icon rail opens full navigation from the same button. At 900 pixels or less, use **Open navigation**. Resizing the window preserves your sidebar preference.
- With the reading pane open, choose **Display preferences → List width** for Narrow, Standard (384 px), or Wide. You can also drag the divider or focus it and press Left or Right to adjust by 16 px, Home or End for the limits, or Enter to reset. A narrower window temporarily limits the displayed width without replacing the saved width. Keyboard users can skip directly to the list or open message from the start of the page.
- Press **?** or choose **Keyboard shortcuts** in Display preferences or the navigation drawer. You can turn off single-key shortcuts for this browser, including **?** and **/**. With shortcuts on, use **/** where search is available, **J** or **K** to open the next or previous message, or **G** followed by **I**, **S** or **D** to open Inbox, Sent or Drafts. If a menu is open, press **Esc** to close it before using these shortcuts. Opening a message can mark it read.
- In list view, press **Enter** on a message to focus its subject. **Esc** returns to the row when it is still in the list. Browser Back and Forward also follow this focus order. These controls remain available with single-key shortcuts off.
- Use the text and code-document icons on the reading toolbar to switch between Plain text and Safe HTML. Hover or focus either icon to see its name. Use Display options to control remote images.
- When mail AI is enabled, open **Mail AI → Translation** in an inbox message. Choose a target language, then select **Translate body** and confirm the provider disclosure. The AI translation appears above the original. [AI guide](./AI.md#translate-a-message--翻译邮件)
- Select **Unsubscribe** beside the sender on eligible inbound mail. For newly received mail with verified one-click headers, confirm to send a request from your browser. The sender can see your IP address. A sender may process the request without letting your browser read the response. In that case, FlareMail shows that the result is unconfirmed. Older messages and messages without verified one-click headers can still offer the sender’s HTTPS unsubscribe page.
- The Inbox offers **All**, **Correspondence**, **Transactions**, **Account security**, **Service notifications**, **Subscriptions**, and **Promotions**. Use the arrow keys, Home or End on the tabs. When the list is too narrow for all seven tabs, use the **Inbox categories** selector. Resizing keeps the selected category. Select messages to change their category or restore automatic classification.
- Choose a domain or address to limit the mailbox. When space is tight, open the compact scope control to see the full address. Choose **All addresses** to remove this limit. The selected identity applies to messages, drafts, counts, and search results.
- Explicitly opening received mail marks it read when the reader is visible in the foreground, including direct links. A default split preview, list refresh, automatic replacement, focus or checkbox selection does not mark it read. Trash and is:trash results never auto-mark mail read.
  Marking it unread while reading keeps it unread until you close and reopen it.
  The Inbox badge shows unread received mail in the selected domain/address,
  independent of category and search. Sidebar and mobile menu badges show work
  needing attention: Inbox unread mail, all Drafts, and Sent mail that is sending,
  delayed, failed/suppressed, bounced, or complained. Normally sent/delivered mail
  is excluded. Starred, Archive, and Trash have no badges. Zero counts are hidden;
  counts above 99 show `99+`, with the full count in the accessible description.
- Returning to a recently visited mailbox/category restores the cached list and
  loaded pages immediately. Older views refresh in the background; use Refresh
  to fetch changes immediately.
- For a subject search, enter a complete filter such as `subject:invoice`. If a filter is incomplete, correct it or use **Clear search**. Reloading an invalid search lets you edit it without opening an old message.
- If a refresh fails, the previous list stays visible only for the same view. Choose **Retry** at the bottom of the list, or dismiss the notice to keep reading with your selection intact. Clear search and filters resets the query, message filter and Inbox category while keeping the selected domain or address. Choose All addresses to expand the scope.
- Use the checkbox to select a row for bulk actions, or the star near the date to flag a message. Neither opens the message. In split view, the highlighted row indicates the message in the reading pane. In the wide list, hover over a row or Tab through it to reach the other actions. Touch screens show these actions directly in the wide list.
- The Inbox checkbox selects the visible rows on this page. Check the count and address in the bulk tools. A conversation row selects the message shown. If a refresh groups a checked message under another row, its check is removed. Use **Clear selection** (×) to exit even with only some rows checked.
- **Matching in thread** can include messages on other pages. **Entire thread** can reach other addresses and folders in this account. Labels and categories always apply only to checked messages. Changing the selection or regrouping a selected conversation resets the scope to **Selected only**. If the selection or scope changes while Mark as read or unread waits for a previous update, the bulk action is cancelled. Check the selection again.
- Star messages, mark them read/unread, archive them, or move them to Trash. A recent delete can be undone; messages in Trash can be restored. Trash spans the Owner's workspace.
- To download an attachment or the original inbound `.eml`, open the active message. Restore it from Trash or release it from quarantine first. Downloads are limited to 15 MiB per inbound attachment, 8 MiB per sent attachment and 25 MiB per original message. If verification fails, refresh and reopen the message. Some older files lack a checksum and Web downloads can only check their size.
- Clients that use the versioned attachment API can confirm a specific file before download. If the file or its message changes, review the current metadata again. These clients cannot download older files without an expected checksum. Existing Web links are unchanged.
- Clients supporting verified file export can save one PDF, PNG, JPEG, GIF or WebP from a managed Inbox or Sent message. Check the account, name, type, size and digest before confirming the destination in Files. If the message changes, select the file again. Files remain untrusted. The default limits are 15 MiB for inbound and 8 MiB for Sent.
- Clients using Inbox v3 can check and then open plain .txt attachments up to 256 KiB from an enabled managed address. Reopen the message if it changes. Archived messages remain available through existing Web links.
- Clients that support verified restore show only deleted items with a matching active address. Check the displayed address and original folder before restoring. Archived messages stay archived. If the response is lost, check the original operation receipt and refresh the folder. Leave an unconfirmed result unresolved. If a concurrent restore interrupts a Web bulk action, refresh and select again.
- To delete one item permanently, open it in Trash and check the subject in the confirmation. Choose **Cancel** or press Escape to go back. If a refresh shows that the item has been restored or replaced, the confirmation closes. **Empty Trash** applies to the whole folder.
- Open a deleted message or draft in Trash to read its own text. Restore sent mail before checking its delivery timeline. If the body fails to load, refresh the list and reopen the item. A load error does not mean the text is empty.
- Create, rename, or delete labels from the sidebar. Labels and Starred provide views across folders. Bulk label changes apply to selected messages on the current page.
- In the reader, choose **Manage labels** to add or remove a label. Up to two of your labels appear below the subject. The number after them counts the remaining labels. Open **Message info** for the full list.
- After a bulk label change, the count shows how many messages the server processed. Some may already have had the requested label state. If the count is incomplete or the result is unknown, choose **Refresh list** and check the labels before trying again. Refreshing does not resend the change. Closing and reopening the dialog keeps the warning. A successful manual refresh or clearing the entire selection lets you start again.
- Bulk actions normally affect selected loaded messages. Thread-wide operations require an explicit scope choice. Selections containing drafts have fewer available actions.

Inbox categories require migration `0028_inbox_categories.sql`. Apply the current ordered migrations through the [deployment procedure](../DEPLOY.md); the repository's migration files do not establish that a remote database has been upgraded.

### Show an inline image privately

On supported clients, open the offline HTML view of a managed Inbox or archived message. Choose an individual placeholder to show its verified PNG or JPEG in memory. Other images stay blocked. If the view expires, the message moves or a file cannot be verified, return to plain text. The Web reader keeps its existing behavior.

### Review moves to Trash and Inbox category changes

Clients that support these optional actions can confirm one to eight selected items from the same managed address and domain, including in Starred and label views. Save edits and resolve pending uploads and sends first. Check each address, subject and source folder. A changed item stops the whole operation. Recover items from Trash to their previous folder or archive. To return to automatic classification, clear the Inbox override. If the result is unknown, check the original receipt and avoid repeating the action. The existing Web controls remain unchanged.

## Search

Open **Search syntax** next to the search field for examples. Search starts after a short pause and waits for input method composition to finish. With the field focused, press Esc or select **Clear search** to remove just the query. Your address, category and message filter stay selected. Trash and Settings have no mail search field.

Use keywords or combine advanced filters:

```text
from:alice@example.com subject:invoice attachment:yes
to:hello@example.com date:2026-10-01
```

Supported filters include `from:`, `to:`, `subject:`, `label:`, `date:`, and `attachment:yes|no`. A date selects that UTC day. Address scope and pagination still apply. See the [search API contract](./API.md#mailbox-search) for syntax and searchable content.

Clients supporting verified attachment changes can add, rename or remove one file at a time on an existing plain-text draft. The limits are ten files, 8 MiB per file and 12 MiB total. Refresh after confirmation. If the result is unclear, keep the local file and check the original receipt without uploading again. The Web workflow is unchanged.

Clients supporting confirmed creation can save one plain-text draft with an explicit active sender and no recipients. This does not send mail. After a timeout, keep the local text and check the original operation receipt before making any further changes.

Clients supporting verified draft editing can update individual fields of an existing plain-text draft. Unchanged fields and attached files stay in place. Blind copies remain hidden, so only replace or clear them deliberately. Reply-To is stored on the draft. Existing Web sending does not transmit a custom Reply-To. If a save is interrupted, keep newer typing and check the original receipt.

Supporting native clients can also check Single Reply for a current, unarchived Inbox source; a complete authority proof recorded during newer inbound ingestion identifies exactly one recipient by verified visible From or explicit unambiguous Reply-To, with no copied recipients. Older messages without a stored proof can offer a separate historical verification action when their original stored message and completed ingest claim qualify. The original is verified only when Reply is chosen; a refused check never falls back to Reply All. If verification fails, start a manual new draft instead. This feature prepares a draft, not a delivery.

Reply All and Forward can prepare an unsaved local preview. Confirm the sending address and every recipient. Forward starts with no recipients. Choose whether to quote plain text and explicitly select any eligible text files. File references still need a separately confirmed download and attachment step. Preview never sends mail.

Clients supporting confirmed saves can create one unsent draft from an unchanged text-only preview of an active, unarchived message. Forward requires a plain-text quote and starts with no recipients. If files were selected, stop and review a new text-only preview explicitly. After a timeout, check the original receipt before proceeding.

Clients supporting verified organization can rename or remove an existing label, or apply one change to up to eight selected items. Removing a label keeps the mail. Confirm the individual messages and addresses shown in the preview. If any item changed, refresh and select again. If a response is lost, check the saved operation receipt before making another change. The Web sidebar and its existing selection limits are unchanged.

Supporting clients can open verified plain text from Archive, Starred and label lists without marking mail read. The list requires a current managed address. If a message moves or the selection expires, refresh and choose it again. HTML-only messages, older unverified text and oversized bodies may be unavailable in this reader. Existing Web detail and HTML views keep their normal behavior.

When the server enables active search proofs, supporting clients can open current results for a managed address in Inbox, Sent or Drafts. The selection expires within five minutes. If the message, address or search changes, search again and select the result. This reader excludes archived, trashed and quarantined mail. Existing Web search is unchanged.

## Compose and send

Start a new message, reply, forward, or open a draft to continue editing. Received and sent message bodies remain historical records; edits belong in a new message or draft.

For new mail, FlareMail prefers a ready sender matching the selected exact address, otherwise the ready global default. Replies and drafts retain their saved identity. Check the sender and its signature before sending.

Check the save status at the bottom of the editor. If it asks you to save manually, choose **Save draft** after editing. In autosave mode you can continue typing during a save. The editor stays open and saves later changes to the same draft. After saving a copy, further edits go to that copy.

If you see **Save unconfirmed**, use **Check save result** to look up the original save. Keep the editor open and avoid saving or sending again while the result is unknown.

Choose the paperclip or click the drop area to pick a file. You can also focus the drop area and press Enter or Space, drop files there, or paste an image. Cancelling the file picker adds nothing.

If you select a file during an autosave, the editor waits for the save to finish before uploading. If the save result is unknown, the upload stops. Check the draft and attachment status before retrying a save or upload.

If another tab changes a draft, load the saved version, save your text as a separate copy, or explicitly confirm an overwrite. A copy does not carry attachments. Recheck the files before sending. Restore a trashed draft and reopen it before editing. If a save or upload might have completed, keep the editor open and check Drafts in another tab before trying again.

Recent-contact suggestions come from mail already loaded in the current session. On desktop, you can move, resize, minimize or maximize the editor. If the window narrows while the editor is minimized, choose **Restore compose window** on the bottom bar to continue editing full screen. The HTML source option starts collapsed.

If a draft is already open, choosing **Reply**, **Forward**, or another draft brings the original editor back with its recipients and text intact. Save or close that draft, then choose the action again.

Choose **Add Cc** or **Add Bcc** to type directly in that field. On narrow screens, **Cc/Bcc** opens both fields and focuses Cc. Press Tab to move to Bcc.

Choose **HTML compose options** in the toolbar to focus the optional HTML source. Collapsing the section keeps your HTML. Use Shift+Tab from the source field to reach the section heading, then Space to collapse it and return focus to the toolbar button.

In Sent, **Submission attempt** records an attempt, including a timeout or rejection. **Submitted to delivery service** confirms acceptance. **Sent** does not guarantee delivery. **Delivered** means the service reported delivery and does not prove anyone read the message. Open and click events do not change delivery status.

If you see **No confirmed status** or **Submission unconfirmed**, use **Refresh delivery receipt** to check the saved record before considering a retry. Refreshing does not resend the message. If the login session expires, keep the compose tab open, sign in again, and review the action before retrying.

Mail folders, categories, search, Starred, and label views show up to 40 mail records per page. Conversation grouping can produce fewer rows or show the same conversation on adjacent pages. Previous page restores a visited page; Next page replaces the current list. Bulk selection and default actions apply to the current page. Explicit filtered-conversation or Owner-conversation expansion remains available; turning a page clears both selection and the expansion choice. Trash also shows 40 records per page. A refresh or change of query restarts server pagination at the first page.

You can page through search results containing Chinese text, emoji or a literal plus sign. Paging also works when older messages have timestamps recorded only to the second. If a saved page fails to load after you sign in again or the server is upgraded, refresh the list and repeat the search.

### Confirm a saved draft in a local simulation

In clients supporting the optional simulation, check the exact sender, Reply-To, To, Cc, Bcc, signed text, thread and every attachment. If Bcc is unknown, explicitly replace or clear the list and save again before review. Confirm one time only. A confirmed draft moves to Sent even if the simulation stops before handoff. An accepted simulation does not indicate delivery. If the result is unknown, look up the original operation only. Do not resend, copy or switch to Web send. The existing Web composer has no new send control.

## Delivery issues

Use **Notifications** in the top bar to view delivery issues across all of your
mail identities. The panel opens with focus on **Close**. Once the list loads,
choose **Refresh** to check for issues and update system status. Press Escape
to close the panel and return focus to **Notifications**.

View the affected message and acknowledge the issue when you
have reviewed it. The message and its delivery status stay in Sent. The
**History** view includes acknowledged and recovered issues. Use **Reopen
issue** to bring back an acknowledged issue that still applies. In Sent, choose
**Pending delivery issues** to narrow the current identity's list.

## Settings and notifications

Open Settings from the desktop sidebar or mobile navigation. The top-right account menu shows your account information, **About**, and **Sign out**. About opens a centered dialog with the project version, GitHub repository link, and `© KnowSky404` attribution. The version comes from the highest stable release tag reachable from the build commit, with the version in `package.json` as a fallback. Close it with its Close button, Escape, or the backdrop. Focus returns to the account button and unsaved settings remain intact.

When the tabs do not fit, use the chevrons to scroll the strip without changing sections. With a tab focused, use Left or Right to move between tabs, Home or End to reach the first or last tab, and Enter or Space to open it.

Settings includes Profile, Notifications, Telegram, Blocked senders, AI, Integrations, and Diagnostics. In a tab with multiple topics, the first section opens by default. Select other section headings to expand them. Use the top-right Save button for tab settings, and use the buttons inside dialogs for individual changes. Profile and Notifications each keep their unsaved inputs when you switch tabs. Telegram uses its own actions. Diagnostics includes shortcuts to Domains and Email addresses. Choose a theme from global Display preferences on desktop or the navigation drawer on mobile. Old Appearance settings links open Profile.

Open **Settings → Diagnostics → Cloudflare usage** to view storage and account usage. Choose Auto, Workers Free or Workers Paid, then save. D1 storage and the Free plan's daily account read and write quotas show warnings at 80% and 90%. Use **Open Trash** to review and permanently delete old mail in batches. If daily quota is low, postpone bulk cleanup until the UTC midnight reset. R2 shows the project bucket's object storage and Standard storage pricing. A partial bucket listing reports a lower bound.

Use the global language control in desktop Display preferences or the mobile navigation drawer. Choose English, Simplified Chinese, or the browser's language. Interface dates, counts, and accessibility labels follow the chosen language; original mail content remains unchanged.

On desktop, open Display preferences in the top-right corner to choose a theme, density, or language directly from the option cards. Each group has one Tab stop; arrow keys switch choices, Home/End select the first/last choice, and Escape closes the panel. Language preferences persist across reloads. The circular service-status icon opens workspace status details; green indicates healthy status and red indicates attention is needed.

In a received message, open **More actions → Block sender…**, verify the exact address, and confirm. You can also add the address under **Settings → Blocked senders**. The current message and earlier mail stay in their existing folders. Future incoming messages from that address go to **Quarantine** and skip Telegram notifications, email notifications, and automatic replies. Open a quarantined message to review it; release it to the inbox before replying or forwarding. Removing a rule affects future mail and does not release existing quarantine. A released message does not remove the rule. Addresses can be forged, so this is an organization tool rather than sender authentication. Mail never sent to this Worker cannot be filtered. This feature requires migration `0029_blocked_senders.sql`.

Telegram notifications are optional. An operator configures the Bot, then the Owner binds a private chat through a one-time confirmation link and chooses privacy and summary settings. The Owner can also enable individual mail action permissions for reading, confirmed replies, sender blocking and organization. [Telegram guide](./TELEGRAM.md)

Use **Settings → AI** to list and manage providers for optional mail summaries and automatic classification. Add or edit a provider in its dialog, then open **Routing and behavior** to choose a default and use that provider alone or rotate among the enabled providers. Save routing changes from the top right. [AI guide](AI.md)

Use **Settings → Integrations → FlareMail MCP Server** to enable optional read-only Remote MCP access. Expand **Authorized clients**, **Tool activity**, or **Connect ChatGPT** when you need those controls. [Remote MCP guide](MCP.md)

### Confirmed real sending (v2 source contract)

The separate confirmed real-send protocol is default closed. When a compatible,
explicitly authorized server and client are available, review the saved draft's
final recipients, body, signature and attachments before confirming once.
An accepted submission is not a delivery receipt. If confirmation becomes
uncertain, check the original operation rather than pressing Send again. This
source contract is not a live service or a release; existing clients must not
fallback to the fake or legacy sending path.
