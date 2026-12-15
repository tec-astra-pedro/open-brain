-- Open Brain database schema, for a NEW Supabase project.
-- Run once in the SQL editor (or with psql) on an empty project.
-- An existing project is upgraded instead with the numbered files in supabase/schema/.
-- Both paths produce the same schema; the integration tests check this.
begin;

create extension if not exists vector with schema extensions;
set local search_path = public, extensions;

-- Thoughts. The embedding is written in a separate update after the row is
-- created, so it is nullable. Vectors are qwen/qwen3-embedding-8b, 4096 dims as
-- halfvec, searched by exact scan (no vector index).
create table thoughts (
  id uuid default gen_random_uuid() primary key,
  content text not null,
  metadata jsonb default '{}'::jsonb,
  embedding halfvec(4096),
  embedding_model text,
  content_fingerprint text,
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);

create index thoughts_metadata_idx on thoughts using gin (metadata);
create index thoughts_created_at_idx on thoughts (created_at desc);
create unique index idx_thoughts_fingerprint
  on thoughts (content_fingerprint)
  where content_fingerprint is not null;

create or replace function update_updated_at()
returns trigger as $$
begin
  new.updated_at = now();
  return new;
end;
$$ language plpgsql;

create trigger thoughts_updated_at
  before update on thoughts
  for each row
  execute function update_updated_at();

-- Semantic search: cosine similarity over embedding, with an optional
-- metadata containment filter.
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

-- Insert, or merge metadata into the existing row with the same normalized content.
CREATE OR REPLACE FUNCTION upsert_thought(p_content TEXT, p_payload JSONB DEFAULT '{}')
RETURNS JSONB AS $$
DECLARE
  v_fingerprint TEXT;
  v_result JSONB;
  v_id UUID;
BEGIN
  v_fingerprint := encode(sha256(convert_to(
    lower(trim(regexp_replace(p_content, '\s+', ' ', 'g'))),
    'UTF8'
  )), 'hex');

  INSERT INTO thoughts (content, content_fingerprint, metadata)
  VALUES (p_content, v_fingerprint, COALESCE(p_payload->'metadata', '{}'::jsonb))
  ON CONFLICT (content_fingerprint) WHERE content_fingerprint IS NOT NULL DO UPDATE
  SET updated_at = now(),
      metadata = thoughts.metadata || COALESCE(EXCLUDED.metadata, '{}'::jsonb)
  RETURNING id INTO v_id;

  v_result := jsonb_build_object('id', v_id, 'fingerprint', v_fingerprint);
  RETURN v_result;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION get_thought_stats()
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
    result jsonb;
BEGIN
    WITH type_counts AS (
        -- Tally occurrences of each thought type
        SELECT metadata->>'type' as key, count(*)::int as val
        FROM thoughts
        WHERE metadata->>'type' IS NOT NULL
        GROUP BY 1
        ORDER BY val DESC
        LIMIT 10
    ),
    topic_counts AS (
        -- Unnest the topics array and tally each unique tag
        SELECT jsonb_array_elements_text(COALESCE(metadata->'topics', '[]'::jsonb)) as key, count(*)::int as val
        FROM thoughts
        GROUP BY 1
        ORDER BY val DESC
        LIMIT 10
    ),
    people_counts AS (
        -- Unnest the people array and tally each unique name
        SELECT jsonb_array_elements_text(COALESCE(metadata->'people', '[]'::jsonb)) as key, count(*)::int as val
        FROM thoughts
        GROUP BY 1
        ORDER BY val DESC
        LIMIT 10
    ),
    overall AS (
        -- Get the total count and the temporal boundaries of the brain
        SELECT
            count(*)::int as total,
            min(created_at) as oldest,
            max(created_at) as newest
        FROM thoughts
    )
    SELECT jsonb_build_object(
        'total', o.total,
        'oldest', o.oldest,
        'newest', o.newest,
        'types', COALESCE((SELECT jsonb_object_agg(key, val) FROM type_counts), '{}'::jsonb),
        'topics', COALESCE((SELECT jsonb_object_agg(key, val) FROM topic_counts), '{}'::jsonb),
        'people', COALESCE((SELECT jsonb_object_agg(key, val) FROM people_counts), '{}'::jsonb)
    ) INTO result
    FROM overall o;

    RETURN result;
END;
$$;

-- Only the edge function (service_role) reads or writes thoughts.
alter table thoughts enable row level security;

create policy "Service role full access"
  on thoughts
  for all
  using (auth.role() = 'service_role');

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
