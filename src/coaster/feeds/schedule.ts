import { runtimeBindings, type Bindings } from '../../auth.server';
import { all, commit } from '../session';
import { ruleEvent } from '../events';
import { Fault } from '../types';
import { feed, feedState, type Feed } from './model';
import { claimFeed, leaseState, pollFeed } from './poll';
import { recordMisses } from './health';
import { receiveDelivery } from './delivery';

async function runFeed(env:Bindings,f:Feed,at:Date){
  const db=env.DB;
  let lease: string;
  try {
    lease=await claimFeed(db,f,feedState(f.id,f.version),{sql:'EXISTS(SELECT 1 FROM c_program_feeds WHERE id=? AND next_run_at<=?)',params:[f.id,at.getTime()]});
  } catch (error) {
    // A retry may release its lease before a second read could explain why the claim failed.
    if (error instanceof Fault && error.status === 409) return;
    throw error;
  }
  try{
    await recordMisses(db,f,at,leaseState(f,lease));
    await pollFeed(env,f,()=>leaseState(f,lease),async delivery=>{await receiveDelivery(db,f,delivery,leaseState(f,lease),at);},at);
    await commit(db,all(feedState(f.id,f.version),leaseState(f,lease)),[db.prepare('UPDATE c_program_feeds SET last_error=NULL,next_run_at=?,lease_id=NULL,lease_until=0 WHERE id=?').bind(at.getTime()+f.interval_minutes*60_000,f.id)]);
  }catch(error){
    const latest=await feed(db,f.id);
    if(!latest?.enabled||latest.lease_id!==lease)return;
    const message=error instanceof Fault?error.message:'The SFTP connection, verified host key or delivery failed; check the program configuration and connect again if needed';
    await commit(db,all(feedState(f.id,f.version),leaseState(f,lease)),[db.prepare('UPDATE c_program_feeds SET last_error=?,next_run_at=?,lease_id=NULL,lease_until=0 WHERE id=?').bind(message,at.getTime()+f.interval_minutes*60_000,f.id),ruleEvent(db,'automation: program feed','program-feed-sync-failed',{}, {feed:f.id,issuer:f.issuer,reason:message,channel:'schedule'})]);
  }
}
/** Public Cron door: actual SFTP pick-up, never a person uploading or an HTTP substitute. */
export async function runProgramFeeds(original:Bindings,at:Date){
  const env=runtimeBindings(original),rows=(await env.DB.prepare('SELECT * FROM c_program_feeds WHERE enabled=1 AND next_run_at<=? AND lease_until<? ORDER BY next_run_at,id LIMIT 10').bind(at.getTime(),Date.now()).all<Feed>()).results;
  for(const f of rows){
    try{await runFeed(env,f,at);}catch(error){const latest=await feed(env.DB,f.id);if(!(error instanceof Fault&&error.status===409&&(!latest?.enabled||latest.lease_until>=Date.now()||latest.next_run_at>at.getTime())))throw error;}
  }
}
