-- Tabla para persistir el historial de ofertas fuera del disco de Render.
-- Ejecutar en Supabase → SQL Editor (una sola vez).

create table if not exists public.offer_history (
  id          text primary key,
  created_at  timestamptz not null default now(),
  source      text,
  applied     boolean not null default false,
  match_score integer default 0,
  title       text,
  data        jsonb not null
);

create index if not exists offer_history_created_at_idx
  on public.offer_history (created_at desc);

-- La app usa la service_role key (que ignora RLS), pero dejamos RLS activo
-- sin políticas públicas: nadie puede leerla con la anon key.
alter table public.offer_history enable row level security;
