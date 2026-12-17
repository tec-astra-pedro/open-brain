-- Integration tests only: removes the Open Brain objects from the local stack.
drop table if exists public.thoughts cascade;
do $$
declare f regprocedure;
begin
  for f in select oid::regprocedure from pg_proc where pronamespace = 'public'::regnamespace loop
    execute 'drop function ' || f || ' cascade';
  end loop;
end $$;
