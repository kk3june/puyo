-- Rooms for friends: up to six players (the host plus five guests). The
-- database only keeps the room code and, for each guest, a host/guest pair of
-- queue rows whose match id carries that pair's WebRTC offer and answer
-- through the existing signal functions. Seats, teams, ready state and the
-- games themselves run over the host's data channels.
create table public.versus_rooms (
  code text primary key check (code ~ '^[A-HJ-NP-Z2-9]{6}$'),
  host text not null unique check (char_length(host) between 1 and 64),
  created_at timestamptz not null default now(),
  seen_at timestamptz not null default now()
);
alter table public.versus_rooms enable row level security;
revoke all on public.versus_rooms from public, anon, authenticated;
grant all on public.versus_rooms to service_role;

-- Closing a room removes its pairs.
alter table public.versus_queue add column room text references public.versus_rooms (code) on delete cascade;
create index versus_queue_room on public.versus_queue (room) where room is not null;

-- A unique_violation on the code means it is taken; the caller retries with another.
create or replace function public.versus_create_room(p_player text, p_code text)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  delete from public.versus_rooms where seen_at < now() - interval '10 minutes' or host = p_player;
  delete from public.versus_signals where created_at < now() - interval '10 minutes';
  insert into public.versus_rooms (code, host) values (p_code, p_player);
  return jsonb_build_object('code', p_code);
end $$;

-- The host's heartbeat: keeps the room and its pairs alive, forgets the pairs
-- the host no longer wants (guests who left), and lists the guests to connect.
create or replace function public.versus_poll_room(p_player text, p_code text, p_drop uuid[])
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  update public.versus_rooms set seen_at = now() where code = p_code and host = p_player;
  if not found then raise exception 'room not found' using errcode = 'P0002'; end if;
  delete from public.versus_queue where room = p_code and match_id = any(coalesce(p_drop, '{}'));
  update public.versus_queue set seen_at = now() where room = p_code;
  return coalesce((select jsonb_agg(jsonb_build_object('matchId', match_id) order by created_at)
    from public.versus_queue where room = p_code and role = 'guest'), '[]'::jsonb);
end $$;

-- A guest takes one of five seats. Joining again replaces the earlier pair.
create or replace function public.versus_join_room(p_player text, p_code text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  target public.versus_rooms;
  mine public.versus_queue;
  new_match uuid := gen_random_uuid();
begin
  select * into target from public.versus_rooms where code = p_code and seen_at > now() - interval '10 minutes' for update;
  if not found then raise exception 'room not found' using errcode = 'P0002'; end if;
  if target.host = p_player then raise exception 'own room' using errcode = '22023'; end if;
  delete from public.versus_queue where room = p_code and match_id in
    (select match_id from public.versus_queue where room = p_code and player = p_player and role = 'guest');
  if (select count(*) from public.versus_queue where room = p_code and role = 'guest') >= 5 then
    raise exception 'room full' using errcode = '53400';
  end if;
  insert into public.versus_queue (player, match_id, role, room) values (target.host, new_match, 'host', p_code);
  insert into public.versus_queue (player, match_id, role, room) values (p_player, new_match, 'guest', p_code) returning * into mine;
  return public.versus_entry(mine);
end $$;

create or replace function public.versus_close_room(p_player text, p_code text)
returns void language sql security definer set search_path = '' as $$
  delete from public.versus_rooms where code = p_code and host = p_player;
$$;

revoke all on function public.versus_create_room(text, text), public.versus_poll_room(text, text, uuid[]),
  public.versus_join_room(text, text), public.versus_close_room(text, text) from public, anon, authenticated;
grant execute on function public.versus_create_room(text, text), public.versus_poll_room(text, text, uuid[]),
  public.versus_join_room(text, text), public.versus_close_room(text, text) to service_role;
