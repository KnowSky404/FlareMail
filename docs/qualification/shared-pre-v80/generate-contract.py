import hashlib,json,pathlib,re,sqlite3,sys

source=pathlib.Path(sys.argv[1])
# Exact production writer and health SQL plus old schema requirements. Columns
# added to other existing tables by 0044..0056 are included as well.
core={'email_messages','workspace_users','workspace_owner','mail_domains','mail_addresses','workspace_email_states','blocked_senders','workspace_inbound_ingest_claims','workspace_attachments','mail_body_objects','workspace_schema_metadata','workspace_search_documents','workspace_search_fts','workspace_drafts','workspace_messages','workspace_telegram_bindings','workspace_telegram_deliveries'}
files=sorted(source.glob('*.sql'))
assert [int(x.name[:4]) for x in files]==list(range(1,57))
manifest=json.loads(pathlib.Path(__file__).with_name('migration-sha256.json').read_text())
assert {x.name:hashlib.sha256(x.read_bytes()).hexdigest() for x in files}==manifest, 'Migration source bytes differ from qualification input'
db=sqlite3.connect(':memory:')

def objects():
    return {x[1]:x for x in db.execute("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'")}

# Preserve quoted SQL tokens, strip comments/formatting, normalize ASCII case
# only for unquoted words. Keep punctuation and numeric spelling unchanged.
_sql_tokens=re.compile(r"--[^\r\n]*|/\*[\s\S]*?\*/|'(?:[^']|'')*'|\"(?:[^\"]|\"\")*\"|`(?:[^`]|``)*`|\[[^\]]*\]|[A-Za-z_][A-Za-z_0-9$]*|[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?|>=|<=|<>|!=|==|\|\||->>|->|\S")
def normalized_sql(sql):
    return ' '.join(t.lower() if re.fullmatch(r'[A-Za-z_][A-Za-z_0-9$]*',t) else t
      for t in _sql_tokens.findall(sql) if not t.startswith(('--','/*')))

def canonical(r):
    return json.dumps(r,ensure_ascii=False,separators=(',',':'))

def columns(t):
    return [(name,typ,nn,pk) for _,name,typ,nn,_,pk in db.execute('PRAGMA table_info('+t+')')]

states={}
for f in files:
    n=int(f.name[:4]); db.executescript(f.read_text())
    if n>=43:
        assert db.execute("select schema_version FROM workspace_schema_metadata WHERE schema_name='flaremail'").fetchone()==(n,)
        states[n]=(objects(),{t:columns(t) for t in core})
base=states[43][0]
base_names=sorted(n for n,(typ,_,table,sql) in base.items() if typ in ('table','view') or (table in core and (typ=='trigger' or (typ=='index' and sql and sql.upper().startswith('CREATE UNIQUE INDEX')))))
introduced=sorted(set().union(*(set(state[0])-set(base) for state in states.values())))
# Verify staged object definitions, including retired trigger names, exactly.
# Ignore original table/trigger SQL formatting, but require their names/targets
# and core columns' declared shapes. Additional triggers on core or new tables
# are unqualified and change the digest.
core_names=sorted(core)
new_tables=sorted({n for n in introduced for o,_ in states.values() if n in o and o[n][0]=='table'})
tracked_tables=sorted(set(core_names)|set(new_tables))
clock_tables=[(47,'workspace_organization_clock'),(51,'workspace_send_clock'),(52,'workspace_filing_clock')]
expected={}
baseline={}
for version,(obj,cols) in states.items():
    rows=[['marker','flaremail','workspace_schema_metadata',str(version)]]
    for n,(typ,_,t,s) in obj.items():
        if n in base_names or n in introduced or (typ=='trigger' and t in tracked_tables):
            rows.append(['object:'+typ,n,t,normalized_sql(s) if n in introduced else ''])
    for t,cs in cols.items():
        rows.extend(['column',n,t,f'{typ.upper()}|{nn}|{pk}'] for n,typ,nn,pk in cs)
    rows.extend(['clock',t,t,'1'] for n,t in clock_tables if version>=n)
    digest=hashlib.sha256('\n'.join(sorted(canonical(r) for r in rows)).encode()).hexdigest()
    if version<45:
        baseline[version]={'sha256':digest,'rows':sorted(rows,key=canonical)}
    else:
        expected[version]=digest
if sys.argv[2:]==['--baseline-json']:
    print(json.dumps(baseline,ensure_ascii=False,indent=2))
    sys.exit(0)
assert not sys.argv[2:], 'Unexpected arguments'
print('// Generated from the exact ordered 0001–0056 migrations; rebuild with the qualification generator.')
print('export const legacyObjects = '+json.dumps(base_names,indent=2)+' as const;')
print('export const stagedObjects = '+json.dumps(introduced,indent=2)+' as const;')
print('export const inboundColumns = '+json.dumps(core_names,indent=2)+' as const;')
print('export const trackedTriggerTables = '+json.dumps(tracked_tables,indent=2)+' as const;')
print('export const clockTables = '+json.dumps(clock_tables,indent=2)+' as const;')
print('export const qualifiedSchemaDigests: Readonly<Record<number, string>> = '+json.dumps(expected,indent=2)+';')
