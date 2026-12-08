# ADR 0012: Rebuildable owner-scoped FTS5 search

Accepted.

Leading-wildcard searches force scans. D1's 50-byte LIKE pattern limit also
breaks longer inputs and short multibyte strings. Use a bounded, rebuildable
projection of canonical mail with an external-content FTS5 index. Keep BCC,
raw MIME and attachment bytes out of the projection. Writes pay index
maintenance cost in exchange for searchable mail without reading R2.

The query parser and compiler use a data-only AST. The browser renders
highlighted results as text segments. The [query compiler tests](../../src/lib/server/search/fts.test.ts)
and the [projection migration](../../migrations/0015_search_fts.sql) specify the boundary.

D1 logical export cannot export virtual tables. Keep canonical and projection
data available while repairing or recreating the virtual layer. See the
[maintenance guide](../DEPLOYMENT.md#search-index-verification-and-d1-export)
for export, rebuild, and authorized recovery.
