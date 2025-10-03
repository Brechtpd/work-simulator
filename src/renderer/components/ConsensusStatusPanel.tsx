import React from 'react';
import type { ConsensusSignal } from '@shared/orchestrator';

type ConsensusStatusPanelProps = {
  signal: ConsensusSignal;
};

const statusColor: Record<ConsensusSignal['status'], string> = {
  pending: '#d97706',
  'in_discussion': '#2563eb',
  achieved: '#16a34a'
};

export const ConsensusStatusPanel: React.FC<ConsensusStatusPanelProps> = ({ signal }) => {
  const color = statusColor[signal.status] ?? '#2563eb';
  return (
    <section className="consensus-status">
      <header className="consensus-status__header">
        <span className="consensus-status__dot" style={{ backgroundColor: color }} />
        <strong>Consensus status:&nbsp;</strong>
        <span>{signal.summary ?? formatStatus(signal.status)}</span>
      </header>
      {signal.unresolved.length > 0 ? (
        <ul className="consensus-status__unresolved">
          {signal.unresolved.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      ) : (
        <p className="consensus-status__message">All collaborators are up to date.</p>
      )}
      <footer className="consensus-status__footer">Last updated {formatRelative(signal.updatedAt)}</footer>
    </section>
  );
};

const formatStatus = (status: ConsensusSignal['status']): string => {
  switch (status) {
    case 'achieved':
      return 'Achieved';
    case 'in_discussion':
      return 'In discussion';
    default:
      return 'Pending';
  }
};

const formatRelative = (timestamp: string): string => {
  const time = new Date(timestamp).getTime();
  if (Number.isNaN(time)) {
    return timestamp;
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
