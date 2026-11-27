-- Esito della "Verifica AI" salvato sulla domanda, così non serve rilanciarla.
--   ai_validated    true quando l'AI concorda con correct_answers
--   ai_validated_at quando è stata fatta l'ultima verifica
--   ai_answers      indici (0-based) indicati dall'AI nell'ultima verifica
--   ai_result       testo dell'ultima verifica, mostrato nel pannello admin
alter table public.questions
  add column if not exists ai_validated    boolean not null default false,
  add column if not exists ai_validated_at timestamptz,
  add column if not exists ai_answers      integer[],
  add column if not exists ai_result       text;
