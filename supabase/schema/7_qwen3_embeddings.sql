-- Qwen3-Embedding-8B vectors: 4096 dims stored as halfvec, searched by exact scan (no index).
-- Additive: the original embedding column, its HNSW index and match_thoughts are untouched.
alter table thoughts add column if not exists embedding_v2 halfvec(4096);
alter table thoughts add column if not exists embedding_model text;

create or replace function match_thoughts_v2(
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
    1 - (t.embedding_v2 <=> query_embedding) as similarity,
    t.created_at
  from thoughts t
  where t.embedding_v2 is not null
    and 1 - (t.embedding_v2 <=> query_embedding) > match_threshold
    and (filter = '{}'::jsonb or t.metadata @> filter)
  order by t.embedding_v2 <=> query_embedding
  limit match_count;
end;
$$;
