# Documentation

[English overview](../README.md) · [简体中文介绍](../README.zh-CN.md) · [GitHub Wiki / 双语手册](https://github.com/KnowSky404/FlareMail/wiki) · [Wiki maintenance / 维护说明](wiki/README.md)

The project overview is available in both languages. Detailed guides currently use English or Chinese as marked below.

## Use and operate FlareMail

| Document | Language | Purpose |
| --- | --- | --- |
| [User guide](./USER_GUIDE.md) | English | Domains, addresses, daily mail actions, search, compose, and settings |
| [Development workflow](./WORKFLOW.md) | 中文 | Risk, CI, reviews and release evidence |
| [Local development](./DEVELOPMENT.md) | English | Local setup, Owner bootstrap, Worker preview, tests, and repository structure |
| [Deployment](../DEPLOY.md) | English | Authoritative first production deployment, upgrades, Custom Domains, Resend, Email Routing, and rollback |
| [Preview and domain setup](./PREVIEW.md) | 中文 | Isolated Preview storage, provider credentials, and identity acceptance |
| [Single-Worker PRE inbound](./specs/single-worker-pre-inbound.md) | 中文 | Proposed SMTP routing, storage isolation, cutover and rollback |
| [Shared inbound routing](./specs/shared-inbound-routing.md) | 中文 | Mailbox and catch-all ownership across PRE and PROD |
| [Maintenance and recovery](./DEPLOYMENT.md) | English | Read-only audits, identity backfill, retention, R2 cleanup, FTS export, and incident recovery |
| [Production checklist](./PRODUCTION_CHECKLIST.md) | English | Release gates, migration review, provider checks, and rollback readiness |
| [AI setup and privacy](./AI.md) | English / 中文 | Provider settings, summary language, explicit consent, limits and troubleshooting |
| [Telegram](./TELEGRAM.md) | English | Bot setup, binding, notifications, mail interaction, privacy, and troubleshooting |

Use [DEPLOY.md](../DEPLOY.md) for deployment order and the current checkout's `migrations/` for schema changes. Historical acceptance records describe their original release and verification scope.

## Build and understand the application

| Document | Language | Purpose |
| --- | --- | --- |
| [AI language and Telegram summary SPEC](./specs/ai-language-and-telegram-summary.md) | 中文 | Language resolution, automatic-summary consent, retry behavior, implementation split and acceptance |
| [List pagination and settings tabs spec](./specs/list-pagination-and-settings-tabs.md) | 中文 | Implemented pagination APIs, independent settings saves, tab navigation, and local acceptance |
| [Account menu and About spec](./specs/account-menu-and-about.md) | 中文 | Menu actions, project metadata, centered dialog, focus behavior and acceptance |
| [Settings and reader spec](./specs/settings-reader-provider-routing.md) | 中文 | Settings hierarchy, reading toolbar, sender action and AI provider routing |
| [Blocked senders spec](./specs/blocked-senders.md) | 中文 | Owner rules, recoverable quarantine, notification boundaries and release constraints |
| [Inbound reliability spec](./specs/inbound-delivery-reliability.md) | 中文 | Ingest conflicts, plus-address identity mapping, routing scope and verification limits |
| [Sidebar attention-count spec](./specs/sidebar-attention-counts.md) | 中文 | Attention badges, sending/exception states, identity scope and acceptance |
| [Navigation and read-state spec](./specs/mailbox-navigation-and-read-state.md) | 中文 | Cache behavior, unread counters, partial state writes and acceptance |
| [Domain refresh and settings spec](./specs/domain-refresh-and-settings.md) | 中文 | Batch checks, automatic health observations, quieter settings, and localized errors |
| [Workspace API](./API.md) | English | Authentication, identity management, mailbox pagination, search, drafts, mutations, and delivery contracts |
| [Owner, identities, and Access ADR](./adr/0014-owner-managed-mail-identities-and-access.md) | English | Authentication and mail ownership architecture |
| [Telegram interactive mail ADR](./adr/0016-telegram-interactive-mail.md) | English | Binding authorization, durable operations, and send recovery |
| [Body storage ADR](./adr/0011-body-storage.md) | English | Mail body storage decisions |
| [FTS5 search ADR](./adr/0012-fts5-search.md) | English | Search projection and index decisions |
| [Outbound attachments ADR](./adr/0013-outbound-attachments.md) | English | Attachment sending decisions |
| [Design system](../DESIGN.md) | 中文 | Visual design, responsive behavior, and accessibility rules |
| [Logo downloads](./brand/README.md) | 中文 / English | Telegram avatars, SVG/PNG/JPG/PDF, and a brand kit ZIP |
| [Brand sources](./design-concepts/flaremail-logo/README.md) | English | Original logo, favicon, and design sources |
| [Runtime budget](./RUNTIME_BUDGET.md) | English | Worker CPU budget and preview measurements |
| [Proposed SLOs](./SLO.md) | English | Reliability objectives and observability expectations |
| [Roadmap](../TODO.md) | 中文 | Remaining product work |

## Review and historical records

| Document | Language | Purpose |
| --- | --- | --- |
| [List pagination and settings analysis](./analysis/list-pagination-and-settings-tabs.md) | 中文 | Baseline source audit, confirmed decisions, functional gaps, and verification limits |
| [UI/UX review](./UI_UE_REVIEW.md) | 中文 | Implemented UI changes, acceptance scope, and verification records |
| [Reading-space QA](./READING_SPACE_QA.md) | 中文 | Layout contracts, browser results, and evidence limits |
| [September acceptance](./ACCEPTANCE_2026-09.md) | 中文 | Reliability fixes and verification for the recorded release |
| [RC-1 record](./RC1_RELEASE.md) | English | Historical behavior, schema, and release risks |
| [Refactor plan](../REFACTOR_PLAN.md) | 中文 | Implementation phases, rollback points, and acceptance boundaries |
