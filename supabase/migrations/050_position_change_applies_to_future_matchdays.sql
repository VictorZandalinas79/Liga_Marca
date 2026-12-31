-- 050_position_change_applies_to_future_matchdays.sql
-- Un cambio de demarcación en `players` cuenta desde la siguiente jornada sin
-- empezar, y nunca en las ya empezadas o jugadas (ahí manda el snapshot de
-- team_players.position, ver 030).
--
-- Antes, la alineación heredada copiaba también la posición antigua, así que el
-- cambio no llegaba nunca a quien no volviera a guardar su equipo.

-- 1) Al heredar la alineación, la posición es la vigente del jugador.
CREATE OR REPLACE FUNCTION public.carry_over_lineups()
RETURNS void AS $$
DECLARE
    target_matchday INTEGER;
    prev_matchday INTEGER;
    prev_matchday_to_copy INTEGER;
    t RECORD;
    target_created_at TIMESTAMPTZ;
    prev_created_at TIMESTAMPTZ;
    temp_prev_md INTEGER;
BEGIN
    SELECT matchday INTO target_matchday
    FROM public.fixtures
    WHERE start_time >= NOW() AND matchday > 0 AND NOT public.is_ignored_matchday(matchday)
    ORDER BY start_time ASC LIMIT 1;
    IF target_matchday IS NULL THEN
        SELECT MAX(matchday) INTO target_matchday
        FROM public.fixtures
        WHERE matchday > 0 AND NOT public.is_ignored_matchday(matchday);
    END IF;
    IF target_matchday IS NULL THEN RETURN; END IF;

    prev_matchday := public.get_chronological_predecessor(target_matchday);
    IF prev_matchday IS NULL THEN
        SELECT MAX(matchday) INTO prev_matchday
        FROM public.fixtures
        WHERE matchday > 0 AND matchday < target_matchday AND NOT public.is_ignored_matchday(matchday);
    END IF;

    FOR t IN SELECT id FROM public.user_teams LOOP
        SELECT MAX(created_at) INTO target_created_at
        FROM public.team_players
        WHERE team_id = t.id AND matchday = target_matchday;

        SELECT MAX(created_at) INTO prev_created_at
        FROM public.team_players
        WHERE team_id = t.id AND matchday = prev_matchday;

        IF prev_created_at IS NULL THEN
            SELECT MAX(matchday) INTO temp_prev_md
            FROM public.team_players
            WHERE team_id = t.id AND matchday < target_matchday
              AND NOT public.is_ignored_matchday(matchday);

            IF temp_prev_md IS NOT NULL THEN
                prev_matchday_to_copy := temp_prev_md;
                SELECT MAX(created_at) INTO prev_created_at
                FROM public.team_players
                WHERE team_id = t.id AND matchday = prev_matchday_to_copy;
            ELSE
                prev_matchday_to_copy := NULL;
            END IF;
        ELSE
            prev_matchday_to_copy := prev_matchday;
        END IF;

        IF prev_matchday_to_copy IS NULL THEN
            CONTINUE;
        END IF;

        IF target_created_at IS NULL OR target_created_at < prev_created_at THEN
            IF target_created_at IS NOT NULL THEN
                DELETE FROM public.team_players
                WHERE team_id = t.id AND matchday = target_matchday;
            END IF;

            INSERT INTO public.team_players (team_id, player_id, is_starter, is_captain, "order", matchday, position)
            SELECT tp.team_id, tp.player_id, tp.is_starter, tp.is_captain, tp."order", target_matchday,
                   COALESCE(pl.position::TEXT, tp.position)
            FROM public.team_players tp
            LEFT JOIN public.players pl ON pl.id = tp.player_id
            WHERE tp.team_id = t.id AND tp.matchday = prev_matchday_to_copy
            ON CONFLICT DO NOTHING;
        END IF;
    END LOOP;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- 2) Si la alineación de una jornada futura ya estaba creada cuando cambia la
--    posición, se actualiza. Una jornada con algún partido empezado no se toca.
CREATE OR REPLACE FUNCTION public.sync_position_to_future_lineups()
RETURNS trigger AS $$
BEGIN
    UPDATE public.team_players tp
    SET position = NEW.position::TEXT
    WHERE tp.player_id = NEW.id
      AND EXISTS (SELECT 1 FROM public.fixtures f WHERE f.matchday = tp.matchday)
      AND NOT EXISTS (
          SELECT 1 FROM public.fixtures f
          WHERE f.matchday = tp.matchday AND f.start_time <= NOW()
      );
    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

DROP TRIGGER IF EXISTS trg_sync_position_to_future_lineups ON public.players;
CREATE TRIGGER trg_sync_position_to_future_lineups
AFTER UPDATE OF position ON public.players
FOR EACH ROW
WHEN (NEW.position IS NOT NULL AND OLD.position IS DISTINCT FROM NEW.position)
EXECUTE FUNCTION public.sync_position_to_future_lineups();

-- 3) Puesta al día de las jornadas futuras ya creadas (cambios anteriores a
--    esta migración, p. ej. A. Santiago).
UPDATE public.team_players tp
SET position = pl.position::TEXT
FROM public.players pl
WHERE pl.id = tp.player_id
  AND pl.position IS NOT NULL
  AND tp.position IS DISTINCT FROM pl.position::TEXT
  AND EXISTS (SELECT 1 FROM public.fixtures f WHERE f.matchday = tp.matchday)
  AND NOT EXISTS (
      SELECT 1 FROM public.fixtures f
      WHERE f.matchday = tp.matchday AND f.start_time <= NOW()
  );
