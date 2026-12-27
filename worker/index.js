import { onRequest as seven } from '../functions/api/seven.js';
import { onRequest as visits } from '../functions/api/visits.js';
import { onRequest as perks } from '../functions/api/perks.js';
import { onRequest as keeper } from '../functions/api/keeper.js';
import { onRequest as freekick } from '../functions/api/freekick.js';
import { onRequest as reactions } from '../functions/api/reactions.js';
import { onRequest as ratings } from '../functions/api/ratings.js';
import { onRequest as league } from '../functions/api/league.js';
import { onRequest as finance } from '../functions/api/finance.js';
import { handleMembers, isMembersPath } from './members.js';
import { autoLinkPlayers, leaguePlayers } from '../src/lib/members/join.js';
import { handleAuth, isAuthPath } from '../functions/api/auth.js';
import { handleMy, isMyPath } from '../functions/api/my.js';
import { handleCharacters } from '../functions/api/characters.js';
import { handleStaff, isStaffPath } from '../functions/api/staff.js';

export default {
  // Every hour (wrangler.jsonc, triggers): members are linked to the player with their name,
  // so one approved before their player was entered needs nobody to press anything.
  async scheduled(_controller, env) {
    await autoLinkPlayers(env.MEMBERS_DB, { players: await leaguePlayers(env.LEAGUE_DB) });
  },
  fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (pathname === '/api/visits') {
      return visits({ request, env });
    }
    if (pathname === '/api/seven') return seven({ request, env });
    if (pathname === '/api/keeper') {
      return keeper({ request, env });
    }
    if (pathname === '/api/freekick') {
      return freekick({ request, env });
    }
    if (pathname === '/api/reactions') {
      return reactions({ request, env });
    }
    if (pathname === '/api/ratings') {
      return ratings({ request, env });
    }
    if (pathname === '/api/league' || pathname.startsWith('/api/league/')) {
      return league({ request, env });
    }
    if (pathname === '/api/finance' || pathname.startsWith('/api/finance/')) {
      return finance({ request, env });
    }
    if (isAuthPath(pathname)) {
      return handleAuth(request, env);
    }
    if (isMyPath(pathname)) {
      return handleMy(request, env);
    }
    if (pathname === '/api/characters') {
      return handleCharacters(request, env);
    }
    if (isStaffPath(pathname)) {
      return handleStaff(request, env);
    }
    if (isMembersPath(pathname)) {
      return handleMembers(request, env, ctx);
    }
    if (pathname.startsWith('/api/perks/')) {
      return perks({ request, env });
    }
    return env.ASSETS.fetch(request);
  },
};
