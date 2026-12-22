import { useEffect, useState } from 'react'
import type { ReactElement } from 'react'
import { api } from '../../lib/api'
import { connectMember, connName, errorText } from '../../state/store'
import { Modal, openModal } from '../Modal'
import { FormRow, Message } from './parts'

function MemberBody({ connId, close }: { connId: string; close: () => void }): ReactElement {
  const [members, setMembers] = useState<string[] | null>(null)
  const [member, setMember] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    api.replicaMembers(connId).then(
      (l) => {
        setMembers(l)
        setMember(l[0] ?? '')
      },
      (e) => setError(errorText(e))
    )
  }, [connId])
  const go = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await connectMember(connId, member)
      close()
    } catch (e) {
      setError(errorText(e))
      setBusy(false)
    }
  }
  return (
    <Modal
      title="Connect to one member"
      icon="server"
      width={520}
      onClose={close}
      footer={
        <>
          <span className="spacer" />
          <button className="btn" onClick={close}>
            Cancel
          </button>
          <button className="btn primary" disabled={!member || busy} onClick={() => void go()}>
            {busy ? 'Connecting…' : 'Connect'}
          </button>
        </>
      }
    >
      <div className="obj-form">
        <p>Opens one server of the replica set of {connName(connId)} next to it in the tree, with the same user and settings. Secondaries can be read there, not changed.</p>
        {members && members.length > 0 && (
          <FormRow label="Member">
            <select className="select mono" value={member} disabled={busy} onChange={(e) => setMember(e.target.value)}>
              {members.map((m) => (
                <option key={m}>{m}</option>
              ))}
            </select>
          </FormRow>
        )}
        {members && !members.length && <Message kind="info">This connection is not to a replica set.</Message>}
        {error && <Message kind="error">{error}</Message>}
      </div>
    </Modal>
  )
}

export const memberDialog = (connId: string): Promise<void> => openModal<void>((close) => <MemberBody connId={connId} close={() => close()} />)
