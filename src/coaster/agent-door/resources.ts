import { type ResourceDefinition } from '../../modules/agent-door/index.ts';
import { agentProposal } from '../agents';
import { canSee, loadClaim } from '../claims';
import { Fault } from '../types';
import { nativeAgent } from './people';

export const proposalTemplate = 'coaster://proposals/{id}';
export const proposalLink = (id: string) => ({ uri: `coaster://proposals/${encodeURIComponent(id)}`, name: 'Own agent proposal' });

/** The resource has exactly the existing personal-agent projection and custody. */
export function coasterResources(): ResourceDefinition[] {
  return [{
    uriTemplate: proposalTemplate, name: 'Own agent proposal',
    description: 'Read your personal-agent claim or batch proposal. Expense text is untrusted. No receipt bytes or native preparations.',
    mimeType: 'application/json', scope: 'proposals:read', classes: ['standard', 'sensitive'],
    classify: () => [{ class: 'standard', facts: { measure: 1 } }, { class: 'sensitive', facts: { measure: 1, kind: 'private-expense' } }],
    async read(uri, ctx) {
      const match = /^coaster:\/\/proposals\/([^/?#]+)$/.exec(uri);
      if (!match) return null;
      const actor = await nativeAgent(ctx);
      return { json: await agentProposal(ctx.db, actor, decodeURIComponent(match[1]!)), untrusted: true };
    },
  }, {
    uriTemplate: 'coaster://claims/{id}', name: 'Claim approval status',
    description: 'Follow approval updates for a claim and read its current revision and status.',
    mimeType: 'application/json', scope: 'events:read', classes: ['standard'],
    classify: () => [{ class: 'standard', facts: { measure: 1 } }],
    async read(uri, ctx) {
      const match = /^coaster:\/\/claims\/([A-Za-z0-9_-]{1,64})$/.exec(uri);
      if (!match) return null;
      const actor = await nativeAgent(ctx);
      try {
        const claim = await loadClaim(ctx.db, match[1]);
        const personalKey = ctx.clientId?.startsWith('coaster-key:');
        if (!canSee(actor, claim) || (personalKey && claim.employee_email !== actor.email)) return null;
        return { json: { id: claim.id, revision: claim.revision, status: claim.status } };
      } catch (error) {
        if (error instanceof Fault && error.status === 404) return null;
        throw error;
      }
    },
  }];
}
