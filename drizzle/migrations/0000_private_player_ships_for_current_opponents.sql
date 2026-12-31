DROP POLICY "Authenticated users can read all player ships" ON public.player_ships;
DROP POLICY "Users can read own ships" ON public.player_ships;
DROP POLICY "Admins can read all player ships" ON public.player_ships;
CREATE POLICY "Owners admins and current opponents can read ships"
ON public.player_ships FOR SELECT TO authenticated
USING (
  user_id = (select auth.uid())
  OR (select public.has_role((select auth.uid()), 'admin'::public.app_role))
  OR (is_active AND user_id IN (
    SELECT m.player2_id FROM public.pvp_matches m
    WHERE m.player1_id = (select auth.uid()) AND m.status = 'active'
    UNION
    SELECT m.player1_id FROM public.pvp_matches m
    WHERE m.player2_id = (select auth.uid()) AND m.status = 'active'
  ))
);
CREATE INDEX IF NOT EXISTS pvp_matches_active_player1_idx ON public.pvp_matches (player1_id, player2_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS pvp_matches_active_player2_idx ON public.pvp_matches (player2_id, player1_id) WHERE status = 'active';
DROP POLICY "Players can insert matches" ON public.pvp_matches;
REVOKE INSERT, UPDATE ON public.pvp_matches FROM authenticated, anon;
GRANT UPDATE (status) ON public.pvp_matches TO authenticated;
CREATE OR REPLACE FUNCTION public.protect_pvp_match_lifecycle()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF current_user IN ('authenticated', 'anon') THEN
    IF NEW.status IS DISTINCT FROM OLD.status AND (
      OLD.status <> 'active' OR NEW.status NOT IN ('completed', 'failed')
    ) THEN
      RAISE EXCEPTION 'Players may only finish or fail active matches' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER protect_pvp_match_lifecycle BEFORE UPDATE ON public.pvp_matches
FOR EACH ROW EXECUTE FUNCTION public.protect_pvp_match_lifecycle();
CREATE OR REPLACE FUNCTION public.claim_opponent(p_user_id uuid, p_display_name text, p_ship_name text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_opponent RECORD;
  v_opp_ship text;
  v_match RECORD;
BEGIN
  IF auth.uid() IS NULL OR p_user_id IS DISTINCT FROM auth.uid() THEN
    RAISE EXCEPTION 'Matchmaking requires the signed-in player identity' USING ERRCODE = '42501';
  END IF;
  DELETE FROM public.pvp_queue
  WHERE id = (
    SELECT id FROM public.pvp_queue WHERE user_id <> p_user_id
    ORDER BY created_at ASC LIMIT 1 FOR UPDATE SKIP LOCKED
  ) RETURNING * INTO v_opponent;
  IF v_opponent IS NULL THEN RETURN NULL; END IF;
  DELETE FROM public.pvp_queue WHERE user_id = p_user_id;
  SELECT s.name INTO v_opp_ship FROM public.player_ships ps
  JOIN public.ships s ON s.id = ps.ship_id
  WHERE ps.user_id = v_opponent.user_id AND ps.is_active = true LIMIT 1;
  INSERT INTO public.pvp_matches (player1_id, player2_id, player1_name, player2_name, player1_ship, player2_ship, status)
  VALUES (p_user_id, v_opponent.user_id, p_display_name, v_opponent.display_name, p_ship_name, COALESCE(v_opp_ship, 'AX15'), 'active')
  RETURNING * INTO v_match;
  RETURN jsonb_build_object('match_id', v_match.id, 'opponent_id', v_opponent.user_id,
    'opponent_name', v_opponent.display_name, 'opponent_ship', COALESCE(v_opp_ship, 'AX15'));
END;
$$;
REVOKE EXECUTE ON FUNCTION public.claim_opponent(uuid,text,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.claim_opponent(uuid,text,text) TO authenticated, service_role;