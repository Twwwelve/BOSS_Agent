import { useState } from 'react';
import type { Profile } from '../../shared/types';
import type { Preparation } from './SingleApplication';
import BatchDelivery, { type DeliveryBatch } from './BatchDelivery';

type Props = {
  visible: boolean;
  profiles: Profile[];
  batches: DeliveryBatch[];
  preparations: Preparation[];
  paired: boolean;
  pending: string;
  preset?: { text: string };
  act: <T>(action: string, path: string, body: unknown) => Promise<T | undefined>;
  onOpen: (jobId: string, preparationId: string, deliveryId?: string) => void;
};

export default function BatchDeliveryWorkspace({ visible, profiles, batches, ...props }: Props) {
  const [profileId, setProfileId] = useState('');
  const eligible = profiles.filter(profile => profile.source === 'UPLOAD' && profile.confirmed && profile.images.length && profile.text.trim());
  const active = batches.find(batch => batch.status === 'running') || batches.find(batch => batch.status === 'paused');
  const profile = active ? profiles.find(item => item.id === active.profile_id)
    : eligible.find(item => item.id === profileId) || eligible[0];

  return <section hidden={!visible} className="batch-delivery-workspace" aria-label="批量投递工作区">
    <header className="jobs-batch-heading"><h2>批量投递</h2></header>
    <div className="batch-delivery-profile">
      <label className="field">投递资料<select aria-label="投递资料" value={profile?.id || ''} disabled={!!props.pending || !!active}
        onChange={event => setProfileId(event.target.value)}>
        {!eligible.length && <option value="">暂无可用资料</option>}
        {active && profile && !eligible.some(item => item.id === profile.id) && <option value={profile.id}>{profile.name}</option>}
        {eligible.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select></label>
    </div>
    {!profile && !active && <p className="batch-delivery-empty">请先在求职资料中添加简历。</p>}
    <BatchDelivery {...props} profile={profile} batches={batches} enabled={visible} />
  </section>;
}
