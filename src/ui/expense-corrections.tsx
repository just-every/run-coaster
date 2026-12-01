import { call, day, moment, type D } from './api';
import { Details, Field, Form } from './parts';

/** Original submitted coding remains alongside the effective export selection. */
export function ExpenseCorrections({claim, item, rows, period, actor, onDone}: {claim:D;item:D;rows:D[];period?:D;actor:D;onDone:()=>Promise<void>}) {
  if (!claim.revision) return null;
  const allowed=actor.roles.owner||actor.roles.finance||actor.roles.bookkeeper||actor.roles.manager&&claim.status==='submitted'&&(claim.assigned_emails?.length?claim.assigned_emails.includes(actor.email):claim.approver_email===actor.email);
  const editable = allowed && ['submitted','approved'].includes(claim.status) && !claim.batch_id;
  return <div aria-label={`Account coding for ${item.merchant}`}>
    {editable && period && !period.canReplace && <p>The submitted splits differ from the closed card posting. This claim cannot post a split correction.</p>}
    {item.allocations.map((part:D,allocation:number)=>{
      const history=rows.filter(c=>c.revision===claim.revision&&c.item_id===item.id&&c.allocation===allocation),latest=history.at(-1);
      const split = item.allocations.length > 1 ? ` ${allocation+1}` : '';
      return <div key={allocation} className="split-line">
        <span>Account {latest?.after_code??part.account_code} · submitted {part.account_code||'none'}{item.allocations.length>1?` · allocation ${allocation+1}`:''}</span>
        {editable&&(!period||period.canReplace)&&<Details label={period ? `Reverse and replace account${split}` : `Correct account${split}`}>
          {period ? <p>Post a reversal and replacement for this allocation after {day(period.closedThrough)}.</p>
            : <p>Only the account code changes. Submitted evidence and amounts stay in place.</p>}
          <Form label={period ? 'Post reversal and replacement' : 'Save account correction'} onSubmit={async v=>{
            await call(`claims/${claim.id}/coding-corrections`,{version:claim.version,revision:claim.revision,item:item.id,allocation,sequence:latest?.sequence??0,...v});
            await onDone();
          }}>
            {period && <Field label="Posting date" name="postedOn" type="date"/>}
            <Field label="New account code" name="accountCode" maxLength={100}/>
            <Field label="Correction reason" name="reason" type="textarea" maxLength={1000}/>
          </Form>
        </Details>}
        {history.length>0&&<Details label="Account correction history"><ol style={{overflowWrap:'anywhere'}}>{history.map(c=><li key={c.id}>#{c.sequence}: {c.before_code||'none'} → {c.after_code} · {c.reason} · {c.actor_email}{c.on_behalf_of?` for ${c.on_behalf_of}`:''} · {moment(c.at)}{c.posted_on && <> · Reversal and replacement posted {day(c.posted_on)}</>}</li>)}</ol></Details>}
      </div>;
    })}
  </div>;
}
