import { signJwt, verifyJwt } from './jwt';

// A signed-in browser proves who it is to the MCP worker with a one-minute ticket from the main worker. Both hold CONNECT_SECRET
// and only the main worker holds JWT_SECRET, so the MCP worker cannot make site logins.

const ISSUER = 'spirit-tracker-api';
const AUDIENCE = 'spirit-tracker-mcp';
const TICKET_SECONDS = 60;

export type TicketPurpose = 'connect' | 'manage';

/** `bind` ties a "connect" ticket to one sign-in attempt; it is empty for "manage" (listing and disconnecting apps). */
export function signTicket(secret: string, userId: string, purpose: TicketPurpose, bind: string): Promise<string> {
  const exp = Math.floor(Date.now() / 1000) + TICKET_SECONDS;
  return signJwt({ sub: userId, exp, iss: ISSUER, aud: AUDIENCE, typ: purpose, jti: bind }, secret);
}

export async function verifyTicket(secret: string, ticket: string, purpose: TicketPurpose, bind: string): Promise<string> {
  const p = await verifyJwt(ticket, secret, { iss: ISSUER, aud: AUDIENCE });
  if (p.typ !== purpose || p.jti !== bind) throw new Error('Invalid token');
  return p.sub;
}
