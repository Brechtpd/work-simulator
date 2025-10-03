import React, { useMemo } from 'react';
import type {
  CollaborationAcknowledgements,
  CollaborationEntry
} from '@shared/orchestrator';

interface CollaborationTimelineProps {
  entries: CollaborationEntry[];
  acknowledgements: CollaborationAcknowledgements;
  selectedEntryId?: string | null;
  onSelect(entry: CollaborationEntry): void;
}

const formatTimestamp = (value: string): string => {
  const time = new Date(value).getTime();
  if (Number.isNaN(time)) {
    return value;
  }
  const diff = Date.now() - time;
  if (diff < 5_000) {
    return 'just now';
  }
  if (diff < 60_000) {
    return `${Math.round(diff / 1_000)}s ago`;
  }
  if (diff < 3_600_000) {
    return `${Math.round(diff / 60_000)}m ago`;
  }
  if (diff < 86_400_000) {
    return `${Math.round(diff / 3_600_000)}h ago`;
  }
  return new Date(time).toLocaleString();
};

const roleLabel: Record<string, string> = {
  analyst_a: 'Analyst A',
  analyst_b: 'Analyst B',
  consensus_builder: 'Consensus',
  implementer: 'Implementer',
  tester: 'Tester',
  reviewer: 'Reviewer',
  splitter: 'Splitter'
};

export const CollaborationTimeline: React.FC<CollaborationTimelineProps> = ({
  entries,
  acknowledgements,
  selectedEntryId,
  onSelect
}) => {
  const sortedEntries = useMemo(() => {
    return [...entries].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }, [entries]);

  const pendingByEntry = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const [role, ack] of Object.entries(acknowledgements)) {
      if (!ack) {
        continue;
      }
      for (const entryId of ack.pendingEntryIds) {
        if (!map.has(entryId)) {
          map.set(entryId, []);
        }
        map.get(entryId)!.push(role);
      }
    }
    return map;
  }, [acknowledgements]);

  if (sortedEntries.length === 0) {
    return <p className="collaboration-timeline__empty">No collaboration entries yet.</p>;
  }

  return (
    <div className="collaboration-timeline">
      <table>
        <thead>
          <tr>
            <th>When</th>
            <th>Author</th>
            <th>Summary</th>
            <th>Pending acks</th>
          </tr>
        </thead>
        <tbody>
          {sortedEntries.map((entry) => {
            const pending = pendingByEntry.get(entry.id) ?? [];
            const isSelected = selectedEntryId === entry.id;
            return (
              <tr
                key={entry.id}
                className={isSelected ? 'collaboration-timeline__row--selected' : undefined}
                onClick={() => onSelect(entry)}
              >
                <td>{formatTimestamp(entry.createdAt)}</td>
                <td>
                  <div className="collaboration-timeline__author">{entry.author}</div>
                  <div className="collaboration-timeline__role">{roleLabel[entry.role] ?? entry.role}</div>
                </td>
                <td>
                  <div className="collaboration-timeline__summary">{entry.summary}</div>
                  {entry.refinementOf ? (
                    <div className="collaboration-timeline__refinement">↳ Refines {entry.refinementOf.sourceEntryId}</div>
                  ) : null}
                </td>
                <td>
                  {pending.length > 0 ? (
                    <span className="collaboration-timeline__pending">{pending.join(', ')}</span>
                  ) : (
                    <span className="collaboration-timeline__pending collaboration-timeline__pending--clear">
                      Clear
                    </span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
};
