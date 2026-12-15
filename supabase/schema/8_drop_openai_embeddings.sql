-- Removes the OpenAI embedding path and gives the Qwen3 objects the plain names:
-- embedding_v2 -> embedding, match_thoughts_v2 -> match_thoughts.
-- The deployed edge function must use the new names: deploy it right after this runs.
-- Also limits the thoughts table and the RPCs to service_role.
-- After this, the end state matches supabase/schema.sql (the fresh-install schema).
begin;

set local search_path = public, extensions;

drop index if exists thoughts_embedding_idx;
drop function if exists match_thoughts(vector, double precision, integer, jsonb);
alter table thoughts drop column if exists embedding;

alter table thoughts rename column embedding_v2 to embedding;
drop function if exists match_thoughts_v2(halfvec, double precision, integer, jsonb);

create function match_thoughts(
  query_embedding halfvec(4096),
  match_threshold float default 0.35,
  match_count int default 10,
  filter jsonb default '{}'::jsonb
)
returns table (
  id uuid,
  content text,
  metadata jsonb,
  similarity float,
  created_at timestamptz
)
language plpgsql
as $$
begin
  return query
  select
    t.id,
    t.content,
    t.metadata,
    1 - (t.embedding <=> query_embedding) as similarity,
    t.created_at
  from thoughts t
  where t.embedding is not null
    and 1 - (t.embedding <=> query_embedding) > match_threshold
    and (filter = '{}'::jsonb or t.metadata @> filter)
  order by t.embedding <=> query_embedding
  limit match_count;
end;
$$;

-- Only the edge function (service_role) reads or writes thoughts.
revoke all on table thoughts from anon, authenticated;
grant select, insert, update, delete on table thoughts to service_role;

revoke all on function match_thoughts(halfvec, double precision, integer, jsonb) from public, anon, authenticated;
revoke all on function upsert_thought(text, jsonb) from public, anon, authenticated;
revoke all on function get_thought_stats() from public, anon, authenticated;
revoke all on function update_updated_at() from public, anon, authenticated;
grant execute on function match_thoughts(halfvec, double precision, integer, jsonb) to service_role;
grant execute on function upsert_thought(text, jsonb) to service_role;
grant execute on function get_thought_stats() to service_role;

commit;
