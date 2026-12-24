import { EntityManager, In } from 'typeorm';
import { EndpointProbeAssignment } from './entities/endpoint-probe-assignment.entity';

/**
 * Removes the assignments between endpoints and connected probes of
 * different members that end with an organization change: those involving
 * one of `userIds`, when they leave their organization or it is deleted.
 * Hosted probes have no owner and are left alone.
 */
export async function removeSharedProbeAssignments(
  manager: EntityManager,
  userIds: string[],
): Promise<void> {
  const assignments = await manager.find(EndpointProbeAssignment, {
    where: [
      { endpoint: { userId: In(userIds) } },
      { probe: { userId: In(userIds) } },
    ],
    relations: { endpoint: true, probe: true },
    select: {
      id: true,
      endpoint: { id: true, userId: true },
      probe: { id: true, userId: true },
    },
  });
  const shared = assignments.filter(
    (a) => a.probe.userId && a.probe.userId !== a.endpoint.userId,
  );
  if (shared.length > 0) {
    await manager.delete(EndpointProbeAssignment, {
      id: In(shared.map((a) => a.id)),
    });
  }
}
