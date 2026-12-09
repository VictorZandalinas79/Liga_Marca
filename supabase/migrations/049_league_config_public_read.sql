-- 049: lectura pública de league_config (igual que fixtures y game_settings).
--
-- Hasta ahora league_config exigía rol `authenticated`, mientras que `fixtures`
-- permite lectura pública (`USING (true)`). Si una petición del cliente salía
-- antes de completarse la sesión o con token caducado, `fixtures` devolvía los
-- 380 partidos pero `league_config` devolvía vacío (`null`), dejando sin aplicar
-- `ignored_matchdays` (p.ej. J23) y mostrando bloqueos falsos.
--
-- Se aplica a mano en el SQL Editor. Es reejecutable.

DROP POLICY IF EXISTS "Authenticated can read league_config" ON public.league_config;
DROP POLICY IF EXISTS "Public can read league_config" ON public.league_config;
CREATE POLICY "Public can read league_config"
    ON public.league_config FOR SELECT
    USING (true);
