-- Prints a canonical description of the Open Brain objects in the public schema
-- (columns, indexes, constraints, functions, triggers, policies, grants, RLS),
-- one line per item, so two databases can be compared with diff.
-- Column order is ignored; everything else must match exactly.
select line from (
  select 'column ' || c.relname || '.' || a.attname || ' ' ||
         format_type(a.atttypid, a.atttypmod) ||
         case when a.attnotnull then ' not null' else '' end ||
         coalesce(' default ' || pg_get_expr(d.adbin, d.adrelid), '') as line
  from pg_attribute a
  join pg_class c on c.oid = a.attrelid
  left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
  where c.relnamespace = 'public'::regnamespace and c.relkind = 'r'
    and a.attnum > 0 and not a.attisdropped
  union all
  select 'index ' || pg_get_indexdef(i.indexrelid)
  from pg_index i join pg_class c on c.oid = i.indrelid
  where c.relnamespace = 'public'::regnamespace
  union all
  select 'constraint ' || conrelid::regclass || ' ' || conname || ' ' || pg_get_constraintdef(oid)
  from pg_constraint where connamespace = 'public'::regnamespace
  union all
  select 'function ' || pg_get_functiondef(p.oid)
  from pg_proc p where p.pronamespace = 'public'::regnamespace
  union all
  select 'function-acl ' || p.oid::regprocedure || ' ' || coalesce((select string_agg(x::text, ',' order by x::text) from unnest(p.proacl) x), 'default')
  from pg_proc p where p.pronamespace = 'public'::regnamespace
  union all
  select 'trigger ' || pg_get_triggerdef(t.oid)
  from pg_trigger t join pg_class c on c.oid = t.tgrelid
  where c.relnamespace = 'public'::regnamespace and not t.tgisinternal
  union all
  select 'policy ' || tablename || ' ' || policyname || ' ' || cmd || ' ' || roles::text ||
         ' using ' || coalesce(qual, '-') || ' check ' || coalesce(with_check, '-')
  from pg_policies where schemaname = 'public'
  union all
  select 'table ' || relname || ' rls=' || relrowsecurity || ' acl=' || coalesce((select string_agg(x::text, ',' order by x::text) from unnest(relacl) x), 'default')
  from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r'
) s
order by line;
