// @vitest-environment node
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const A = '00000000-0000-0000-0000-000000000001';
const B = '00000000-0000-0000-0000-000000000002';
const C = '00000000-0000-0000-0000-000000000003';
const ADMIN = '00000000-0000-0000-0000-000000000004';
const SHIP = '00000000-0000-0000-0000-000000000010';
const MATCH = '00000000-0000-0000-0000-000000000020';
let db: PGlite;

async function actor(id: string, role = 'authenticated') {
  await db.exec('RESET ROLE');
  await db.query("SELECT set_config('request.jwt.claim.sub', $1, false)", [id]);
  await db.exec(`SET ROLE ${role}`);
}
async function visible() {
  return (await db.query<{ id: string }>('SELECT id FROM public.player_ships ORDER BY id')).rows.map(r => r.id);
}

describe('ship privacy enforced by PostgreSQL', () => {
  beforeAll(async () => {
    db = new PGlite();
    // Recreate the relevant pre-migration schema and policies, then execute the
    // actual production migration, not a JavaScript copy of its predicates.
    await db.exec(`
      CREATE ROLE authenticated; CREATE ROLE anon; CREATE ROLE service_role BYPASSRLS;
      CREATE SCHEMA auth;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
        SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
      $$;
      GRANT USAGE ON SCHEMA auth TO authenticated, anon;
      CREATE TYPE public.app_role AS ENUM ('admin', 'moderator', 'user');
      CREATE TABLE public.user_roles (user_id uuid, role public.app_role);
      CREATE FUNCTION public.has_role(_user_id uuid, _role public.app_role)
      RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
        SELECT EXISTS(SELECT 1 FROM user_roles WHERE user_id = _user_id AND role = _role)
      $$;
      CREATE TABLE public.ships (id uuid PRIMARY KEY, name text);
      CREATE TABLE public.player_ships (
        id text PRIMARY KEY, user_id uuid, ship_id uuid REFERENCES ships(id),
        is_active boolean, active_skin_id uuid, active_jet_skin_id uuid
      );
      CREATE TABLE public.pvp_matches (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), player1_id uuid, player2_id uuid,
        player1_name text, player2_name text, player1_ship text, player2_ship text,
        status text, winner_id uuid, player1_reported_result text, player2_reported_result text
      );
      CREATE TABLE public.pvp_queue (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, display_name text,
        created_at timestamptz DEFAULT now()
      );
      GRANT ALL ON public.player_ships, public.pvp_matches, public.pvp_queue TO authenticated, anon, service_role;
      GRANT SELECT ON public.ships TO authenticated;
      ALTER TABLE public.player_ships ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.pvp_matches ENABLE ROW LEVEL SECURITY;
      CREATE POLICY "Authenticated users can read all player ships" ON player_ships FOR SELECT TO authenticated USING (true);
      CREATE POLICY "Users can read own ships" ON player_ships FOR SELECT TO authenticated USING (auth.uid() = user_id);
      CREATE POLICY "Admins can read all player ships" ON player_ships FOR SELECT TO authenticated USING (has_role(auth.uid(), 'admin'));
      CREATE POLICY "Users can insert own ships" ON player_ships FOR INSERT TO authenticated WITH CHECK (auth.uid() = user_id);
      CREATE POLICY "Users can update own ships" ON player_ships FOR UPDATE TO authenticated USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
      CREATE POLICY "Players can insert matches" ON pvp_matches FOR INSERT TO authenticated WITH CHECK (auth.uid() = player1_id);
      CREATE POLICY "Players can read own matches" ON pvp_matches FOR SELECT TO authenticated USING (auth.uid() = player1_id OR auth.uid() = player2_id);
      CREATE POLICY "Players can update own matches" ON pvp_matches FOR UPDATE TO authenticated USING (auth.uid() = player1_id OR auth.uid() = player2_id);
      INSERT INTO user_roles VALUES ('${ADMIN}', 'admin');
      INSERT INTO ships VALUES ('${SHIP}', 'AX15');
    `);
    await db.exec(readFileSync('drizzle/migrations/0000_private_player_ships_for_current_opponents.sql', 'utf8'));
  });
  beforeEach(async () => {
    await db.exec(`RESET ROLE; TRUNCATE player_ships, pvp_matches, pvp_queue;
      INSERT INTO player_ships (id,user_id,ship_id,is_active) VALUES
        ('a-active','${A}','${SHIP}',true), ('a-stored','${A}','${SHIP}',false),
        ('b-active','${B}','${SHIP}',true), ('b-stored','${B}','${SHIP}',false),
        ('c-active','${C}','${SHIP}',true);
      INSERT INTO pvp_matches (id,player1_id,player2_id,status) VALUES ('${MATCH}','${A}','${B}','active');
    `);
  });
  afterAll(async () => { await db?.close(); });

  it('lets owners read their complete collection', async () => {
    await actor(C); expect(await visible()).toEqual(['c-active']);
  });
  it('lets the first player see only the opponent’s equipped ship', async () => {
    await actor(A); expect(await visible()).toEqual(['a-active', 'a-stored', 'b-active']);
  });
  it('lets the second player see only the opponent’s equipped ship', async () => {
    await actor(B); expect(await visible()).toEqual(['a-active', 'b-active', 'b-stored']);
  });
  it('preserves administrator collection access', async () => {
    await actor(ADMIN); expect(await visible()).toHaveLength(5);
  });
  it.each(['completed', 'failed'])('revokes opponent reads for %s matches', async status => {
    await db.query('UPDATE pvp_matches SET status=$1', [status]);
    await actor(A); expect(await visible()).toEqual(['a-active', 'a-stored']);
  });
  it('hides all ship ownership from signed-out callers', async () => {
    await actor('', 'anon'); expect(await visible()).toEqual([]);
  });
  it('does not let opponents edit each other’s ships', async () => {
    await actor(A);
    const result = await db.query("UPDATE player_ships SET is_active=false WHERE id='b-active' RETURNING id");
    expect(result.rows).toEqual([]);
    await actor(B); expect(await visible()).toContain('b-active');
  });
  it('still lets owners equip their own ships', async () => {
    await actor(A);
    expect((await db.query("UPDATE player_ships SET is_active=false WHERE id='a-active' RETURNING id")).rows).toHaveLength(1);
  });
  it('rejects direct creation of a fabricated match', async () => {
    await actor(A);
    await expect(db.query('INSERT INTO pvp_matches (player1_id,player2_id,status) VALUES ($1,$2,$3)', [A,C,'active'])).rejects.toThrow(/permission denied/);
  });
  it('rejects changing a match’s opponent', async () => {
    await actor(A);
    await expect(db.query('UPDATE pvp_matches SET player2_id=$1 WHERE id=$2', [C,MATCH])).rejects.toThrow(/permission denied/);
  });
  it.each(['completed', 'failed'])('allows ending an active match as %s', async status => {
    await actor(A);
    await db.query('UPDATE pvp_matches SET status=$1 WHERE id=$2', [status,MATCH]);
    expect(await visible()).toEqual(['a-active', 'a-stored']);
  });
  it.each(['completed', 'failed'])('rejects reopening a %s match', async status => {
    await db.query('UPDATE pvp_matches SET status=$1', [status]);
    await actor(B);
    await expect(db.exec("UPDATE pvp_matches SET status='active'")).rejects.toThrow(/only finish or fail/);
  });
  it('rejects matchmaking with another player’s identity', async () => {
    await actor(A);
    await expect(db.query("SELECT claim_opponent($1,'Pilot','AX15')", [C])).rejects.toThrow(/signed-in player identity/);
  });
  it('rejects matchmaking without an identity even with the authenticated role', async () => {
    await actor('');
    await expect(db.query("SELECT claim_opponent($1,'Pilot','AX15')", [A])).rejects.toThrow(/signed-in player identity/);
  });
  it('does not expose matchmaking to anonymous callers', async () => {
    await actor('', 'anon');
    await expect(db.query("SELECT claim_opponent($1,'Pilot','AX15')", [A])).rejects.toThrow(/permission denied/);
  });
  it('creates a legitimate match atomically and enables opponent ship loading', async () => {
    await db.exec(`TRUNCATE pvp_matches; INSERT INTO pvp_queue (user_id,display_name) VALUES ('${B}','Opponent'),('${A}','Pilot');`);
    await actor(A);
    const result = await db.query<{ match: { opponent_id: string } }>("SELECT claim_opponent($1,'Pilot','AX15') AS match", [A]);
    expect(result.rows[0].match.opponent_id).toBe(B);
    expect(await visible()).toEqual(['a-active', 'a-stored', 'b-active']);
    await actor(B); expect(await visible()).toEqual(['a-active', 'b-active', 'b-stored']);
    await db.exec('RESET ROLE');
    expect((await db.query('SELECT * FROM pvp_queue')).rows).toEqual([]);
  });
  it('preserves server-side result updates', async () => {
    await actor('', 'service_role');
    await db.query('UPDATE pvp_matches SET player1_reported_result=$1,winner_id=$2,status=$3', ['victory',A,'completed']);
    expect((await db.query('SELECT status FROM pvp_matches')).rows).toEqual([{ status: 'completed' }]);
  });
});