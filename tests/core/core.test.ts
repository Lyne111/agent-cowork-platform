import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Core } from '../../packages/core/src/index.js';
import { Store } from '../../packages/core/src/store.js';
import type { Task, Run } from '../../packages/protocol/src/index.js';

function fixture(t: test.TestContext) {
  const dir=mkdtempSync(join(tmpdir(),'agent-cowork-core-'));let core=new Core(join(dir,'state.sqlite'));
  t.after(()=>{core.close();rmSync(dir,{recursive:true,force:true});});
  const project=core.addProject({name:'Example',path:join(dir,'repo'),baseCommit:'a'.repeat(40)});
  let n=0;const req=()=>`request-${++n}`;
  const task=(reviewerIds:string[]=[])=>core.createTask({requestId:req(),projectId:project.id,title:'Export CSV',goal:'Add CSV export',criteria:'Unicode and filter tests pass',ownerId:'codex-implementer',reviewerIds});
  const queue=(task:Task,path=join(dir,task.id))=>core.enqueueTask({requestId:req(),taskId:task.id,expectedVersion:core.getTask(task.id).version,workspacePath:path});
  const finish=(run:Run)=>core.confirmResult({runId:run.id,status:'succeeded',evidence:'Native turn completed normally; captured transport result.'});
  const artifact=(run:Run)=>core.addArtifact({runId:run.id,path:join(dir,'artifacts',run.id),hash:'b'.repeat(64),files:[{path:'export.ts',sha256:'c'.repeat(64),size:100}],summary:'CSV export implementation',diff:'+export function csv() {}',baseCommit:project.baseCommit});
  return {get core(){return core;},dir,project,req,task,queue,finish,artifact,restart(){core.close();core=new Core(join(dir,'state.sqlite'));return core;}};
}

test('stable requests deduplicate across restart and reject payload reuse; invalid command rolls back',t=>{
  const f=fixture(t);const input={requestId:f.req(),projectId:f.project.id,title:'One',goal:'Goal',criteria:'Criteria',ownerId:'codex-implementer'};
  const first=f.core.createTask(input);f.restart();assert.deepEqual(f.core.createTask(input),first);
  assert.throws(()=>f.core.createTask({...input,title:'Changed'}),{code:'REQUEST_CONFLICT'});
  assert.throws(()=>f.core.createTask({...input,requestId:f.req(),ownerId:'missing'}),{code:'NOT_FOUND'});
  assert.equal(f.core.snapshot().tasks.length,1);assert.equal(f.core.snapshot().commands.length,1);
});

test('dispatch outbox and run survive restart; uncertain send is never repeated',t=>{
  const f=fixture(t);const task=f.task();const run=f.queue(task);
  assert.equal(f.core.snapshot().commands.find(c=>c.runId===run.id)?.status,'pending');
  f.restart();assert.equal(f.core.getRun(run.id).status,'queued');assert.equal(f.core.claimNext()?.id,run.id);
  f.restart();assert.equal(f.core.getRun(run.id).status,'unverified');assert.equal(f.core.getTask(task.id).frozen,true);
  assert.equal(f.core.claimNext(),null);assert.equal(f.core.snapshot().commands.find(c=>c.runId===run.id)?.status,'unverified');
  assert.throws(()=>f.core.reworkTask({requestId:f.req(),taskId:task.id,expectedVersion:f.core.getTask(task.id).version}),{code:'RUN_ACTIVE'});
});

test('one writer per task and per workspace, including unverified execution',t=>{
  const f=fixture(t);const task=f.task();const run=f.queue(task,join(f.dir,'shared'));
  assert.throws(()=>f.queue(task),{code:'FLOW_LIMIT'});
  assert.throws(()=>f.queue(f.task(),run.workspacePath),{code:'WORKSPACE_BUSY'});
  f.core.claimNext();f.restart();assert.throws(()=>f.queue(f.task(),run.workspacePath),{code:'WORKSPACE_BUSY'});
});

test('pause persists; disabling a profile blocks queued sends without rewriting its snapshot',t=>{
  const f=fixture(t);const run=f.queue(f.task());f.core.setPaused(true);f.restart();assert.equal(f.core.claimNext(),null);
  const profile=f.core.getProfile(run.profileId);f.core.saveProfile({...profile,enabled:false,expectedVersion:profile.version});f.core.setPaused(false);assert.equal(f.core.claimNext(),null);
  const disabled=f.core.getProfile(run.profileId);f.core.saveProfile({...disabled,enabled:true,model:'new-model',expectedVersion:disabled.version});
  const claimed=f.core.claimNext()!;assert.equal(claimed.context.profile.model,null);assert.equal(claimed.profileVersion,1);assert.equal(claimed.model,null);
});

test('two dispatchers cannot claim a run twice, and paused commands stay queued',t=>{
  const f=fixture(t);const run=f.queue(f.task());const second=new Core(join(f.dir,'state.sqlite'),{recover:false});
  try { assert.equal(f.core.claimNext()?.id,run.id);assert.equal(second.claimNext(),null);f.core.setPaused(true);const later=f.queue(f.task());assert.equal(second.claimNext(),null);assert.equal(second.getRun(later.id).status,'queued'); }
  finally {second.close();}
});

test('AI statements cannot assert tool success; terminal state and events are monotonic',t=>{
  const f=fixture(t);const task=f.task();const run=f.queue(task);f.core.claimNext();
  assert.throws(()=>f.core.recordEvent({id:'fake',runId:run.id,type:'result',source:'agent',text:'done',status:'succeeded',evidence:'I say done'}),{code:'INVALID_SOURCE'});
  assert.equal(f.core.eventsAfter(0).some(e=>e.id==='fake'),false);
  assert.throws(()=>f.core.recordEvent({id:'no-evidence',runId:run.id,type:'result',source:'tool',text:'done',status:'succeeded'}),{code:'EVIDENCE_REQUIRED'});
  f.finish(run);assert.equal(f.core.getTask(task.id).status,'blocked'); // A normal end is not an artifact.
  const event={id:'late',runId:run.id,type:'progress',source:'tool' as const,text:'Late progress',status:'running' as const};
  const stored=f.core.recordEvent(event);assert.deepEqual(f.core.recordEvent(event),stored);assert.equal(f.core.getRun(run.id).status,'succeeded');
  assert.throws(()=>f.core.recordEvent({...event,text:'Changed'}),{code:'EVENT_CONFLICT'});
});

test('stop freezes dispatch, retains locks until tool confirmation, and prevents late artifacts',t=>{
  const f=fixture(t);const task=f.task();const run=f.queue(task,join(f.dir,'shared'));f.core.claimNext();
  const approval=f.core.addApproval({runId:run.id,nativeId:'permission-1',kind:'command',prompt:'Run tests?',options:['allow','deny']});
  assert.equal(f.core.requestStop(task.id).length,1);assert.equal(f.core.getRun(run.id).status,'stopping');
  assert.equal(f.core.snapshot().approvals.find(a=>a.id===approval.id)?.status,'expired');
  assert.throws(()=>f.core.answerApproval(approval.id,'allow'),{code:'REQUEST_EXPIRED'});
  assert.throws(()=>f.queue(f.task(),run.workspacePath),{code:'WORKSPACE_BUSY'});
  f.core.confirmResult({runId:run.id,status:'stopped',evidence:'Native interrupt completed; descendants ended.'});
  assert.equal(f.core.getTask(task.id).status,'blocked');f.queue(f.task(),run.workspacePath);
  const lateTask=f.task();const lateRun=f.queue(lateTask);f.core.claimNext();f.core.claimNext();
  f.core.requestStop(lateTask.id);f.finish(lateRun);assert.throws(()=>f.artifact(lateRun),{code:'STALE_RUN'});
});

test('global stop only freezes tasks with unfinished runs and reuses the same intent', t => {
  const f = fixture(t);
  const pending = f.task();
  const completedRun = f.queue(f.task());
  f.core.claimNext();
  f.finish(completedRun);
  f.artifact(completedRun);
  const ready = f.core.getTask(completedRun.taskId);
  assert.equal(ready.status, 'awaiting_acceptance');

  const uncertain = f.queue(f.task());
  f.core.claimNext();
  f.restart();
  const sending = f.queue(f.task());
  assert.equal(f.core.claimNext()?.id, sending.id);
  const queued = f.queue(f.task());

  f.core.stopAll();
  assert.equal(f.core.getRun(queued.id).status, 'stopped');
  assert.equal(f.core.getRun(sending.id).status, 'stopping');
  assert.equal(f.core.getRun(uncertain.id).status, 'unverified');
  assert.equal(f.core.claimNext(), null);
  const stopped = f.core.snapshot();
  f.core.stopAll();
  assert.deepEqual(f.core.snapshot(), stopped);
  f.core.setPaused(false);
  assert.deepEqual(f.core.getTask(pending.id), pending);
  assert.deepEqual(f.core.getTask(ready.id), ready);
  assert.equal(f.core.claimNext(), null);
});

test('a stop scope survives restart and resume starts a fresh scope even after ordinary pause', t => {
  const f = fixture(t);
  const first = f.queue(f.task());
  f.core.setPaused(true);
  f.core.stopAll();
  assert.equal(f.core.getRun(first.id).status, 'stopped');
  const later = f.queue(f.task());
  f.restart();
  f.core.stopAll();
  assert.equal(f.core.getRun(later.id).status, 'queued');
  assert.equal(f.core.getTask(later.taskId).frozen, false);
  f.core.setPaused(false);
  f.core.stopAll();
  assert.equal(f.core.getRun(later.id).status, 'stopped');
});

test('cancel intent stays blocked until original execution ends; unsent runs cancel immediately',t=>{
  const f=fixture(t);const task=f.task();const run=f.queue(task);f.core.claimNext();f.core.requestStop(task.id,true);
  assert.equal(f.core.getTask(task.id).status,'blocked');f.core.confirmResult({runId:run.id,status:'stopped',evidence:'Confirmed process exit'});assert.equal(f.core.getTask(task.id).status,'cancelled');
  const queuedTask=f.task();const queued=f.queue(queuedTask);f.core.requestStop(queuedTask.id,true);assert.equal(f.core.getRun(queued.id).status,'stopped');assert.equal(f.core.getTask(queuedTask.id).status,'cancelled');
});

test('a queued review skip loses to a claim and rolls back invalid decisions', t => {
  const f = fixture(t);
  const task = f.task(['harness-reviewer', 'antigravity-checker']);
  const writer = f.queue(task);
  f.core.claimNext(); f.finish(writer);
  const artifact = f.artifact(writer);
  const [first, second] = f.core.snapshot().runs.filter(r => r.role === 'review');
  const decision = { taskId: task.id, artifactId: artifact.id, profileId: first.profileId, expectedVersion: f.core.getTask(task.id).version, reason: 'Checked' };
  assert.throws(() => f.core.skipReview({ ...decision, reason: '' }), { code: 'INVALID_INPUT' });
  assert.equal(f.core.getRun(first.id).status, 'queued');
  assert.equal(f.core.snapshot().commands.find(c => c.runId === first.id)?.status, 'pending');
  assert.equal(f.core.claimNext()?.id, first.id);
  assert.throws(() => f.core.skipReview(decision), { code: 'RUN_ACTIVE' });
  f.core.skipReview({ ...decision, profileId: second.profileId });
  f.restart();
  assert.throws(() => f.core.skipReview({ ...decision, expectedVersion: f.core.getTask(task.id).version }));
  assert.equal(f.core.getRun(first.id).status, 'unverified');
  assert.equal(f.core.snapshot().reviews.length, 1);
});

test('the last review receipt after cancellation preserves exit evidence without requesting a decision', t => {
  const f = fixture(t);
  const task = f.task(['harness-reviewer']);
  const writer = f.queue(task);
  f.core.claimNext(); f.finish(writer); f.artifact(writer);
  const review = f.core.claimNext()!;
  f.core.requestStop(task.id, true);
  const cursor = f.core.snapshot().lastEventSeq;
  f.core.recordSuccessfulReview(review.id, { evidence: 'Original exit.', review: { verdict: 'pass', text: 'Late opinion.' } });
  assert.equal(f.core.getTask(task.id).status, 'cancelled');
  assert.equal(f.core.getRun(review.id).evidence, 'Original exit.');
  assert.deepEqual(f.core.snapshot().reviews, []);
  assert.deepEqual(f.core.eventsAfter(cursor).map(event => event.type), ['run.succeeded']);
});

test('fixed artifact reviews lead to user-only acceptance; model objections are preserved',t=>{
  const f=fixture(t);const task=f.task(['harness-reviewer','antigravity-checker']);const run=f.queue(task);f.core.claimNext();f.finish(run);const artifact=f.artifact(run);
  assert.equal(f.core.getTask(task.id).status,'running');
  for(const profileId of task.reviewerIds) {
    const review = f.core.claimNext()!;
    assert.equal(review.profileId, profileId);
    assert.equal(review.workspacePath, join(artifact.path, 'snapshot'));
    assert.equal(review.context.artifactId, artifact.id);
    assert.equal(review.context.decisions.length, 0);
    f.finish(review);
    f.core.addReview({runId:review.id,artifactId:artifact.id,verdict:'changes_requested',text:'Check quoted fields before accepting.'});
  }
  const ready=f.core.getTask(task.id);assert.equal(ready.status,'awaiting_acceptance');
  const input={requestId:f.req(),taskId:task.id,artifactId:artifact.id,expectedVersion:ready.version};
  assert.throws(()=>f.core.acceptTask(input,'agent'),{code:'FORBIDDEN'});
  const accepted=f.core.acceptTask(input);assert.deepEqual(f.core.acceptTask(input),accepted);assert.equal(f.core.getTask(task.id).status,'completed');assert.equal(f.core.snapshot().reviews.length,2);
});

test('rework invalidates old pages and events; review skips require an explicit user record',t=>{
  const f=fixture(t);const task=f.task(['harness-reviewer']);const run=f.queue(task);f.core.claimNext();f.finish(run);
  const reviewer = f.core.getProfile('harness-reviewer');
  f.core.saveProfile({ ...reviewer, expectedVersion: reviewer.version, enabled: false });
  const oldArtifact=f.artifact(run);
  f.core.skipReview({taskId:task.id,profileId:'harness-reviewer',artifactId:oldArtifact.id,reason:'Manual review performed separately',expectedVersion:f.core.getTask(task.id).version});
  const oldPage=f.core.getTask(task.id);assert.equal(oldPage.status,'awaiting_acceptance');
  const rework=f.core.reworkTask({requestId:f.req(),taskId:task.id,expectedVersion:oldPage.version});const next=f.queue(rework);f.core.claimNext();
  f.core.recordEvent({id:'stale-success',runId:run.id,type:'result',source:'tool',text:'old completed',status:'succeeded',evidence:'old native end'});
  assert.equal(f.core.getTask(task.id).status,'running');assert.equal(f.core.getRun(next.id).status,'sending');
  assert.throws(()=>f.core.acceptTask({requestId:f.req(),taskId:task.id,artifactId:oldArtifact.id,expectedVersion:oldPage.version}),{code:'STALE_VERSION'});
  assert.equal(f.core.snapshot().reviews[0]?.skipped,true);
});

test('artifact registration rolls back if a review command cannot be persisted', t => {
  const f = fixture(t);
  const task = f.task(['harness-reviewer', 'antigravity-checker']);
  const run = f.queue(task);
  f.core.claimNext();
  f.finish(run);
  f.core.createTask({ requestId: `review:${run.id}:antigravity-checker`, projectId: task.projectId,
    title: 'Existing command', goal: 'Keep original', criteria: 'Unchanged', ownerId: 'codex-implementer' });
  assert.throws(() => f.artifact(run), { code: 'REQUEST_CONFLICT' });
  const state = f.core.snapshot();
  assert.equal(state.artifacts.length, 0);
  assert.equal(state.runs.length, 1);
  assert.equal(f.core.getTask(task.id).artifactId, null);
});

test('scoped rule revisions do not leak through reusable roles or mutate active contexts',t=>{
  const f=fixture(t);const other=f.core.addProject({name:'Other',path:join(f.dir,'other'),baseCommit:'d'.repeat(40)});
  f.core.saveRule({scope:'global',kind:'rule',content:'Use evidence.',confirmed:true});
  const local=f.core.saveRule({scope:'role',profileId:'codex-implementer',projectId:f.project.id,kind:'experience',content:'Private project detail.',confirmed:true});
  assert.throws(()=>f.core.saveRule({scope:'global',kind:'rule',content:'unapproved',confirmed:false}),{code:'CONFIRMATION_REQUIRED'});
  const run=f.queue(f.task());f.core.saveRule({id:local.id,expectedVersion:local.version,scope:'role',profileId:'codex-implementer',projectId:f.project.id,kind:'experience',content:'Updated project detail.',confirmed:true});
  assert.equal(f.core.getRun(run.id).context.rules.find(r=>r.id===local.id)?.content,'Private project detail.');
  const task=f.core.createTask({requestId:f.req(),projectId:other.id,title:'Other task',goal:'Goal',criteria:'Criteria',ownerId:'codex-implementer'});const another=f.queue(task);
  assert.equal(another.context.rules.length,1);assert.equal(another.context.rules[0]?.scope,'global');
});

test('native request deduplication, answer types, actor checks and stale request expiry',t=>{
  const f=fixture(t);const run=f.queue(f.task());f.core.claimNext();
  const approvalInput={runId:run.id,nativeId:'p1',kind:'file_change',prompt:'Apply patch?',options:['allow_once','deny']};const approval=f.core.addApproval(approvalInput);assert.equal(f.core.addApproval(approvalInput).id,approval.id);
  assert.throws(()=>f.core.answerApproval(approval.id,'yes'),{code:'INVALID_ANSWER'});assert.throws(()=>f.core.answerApproval(approval.id,'allow_once','agent'),{code:'FORBIDDEN'});
  f.core.answerApproval(approval.id,'deny');assert.throws(()=>f.core.answerApproval(approval.id,'allow_once'),{code:'REQUEST_EXPIRED'});
  const question=f.core.addQuestion({runId:run.id,nativeId:'q1',prompt:'Which delimiter?'});f.core.answerQuestion(question.id,'Comma');
  const pending=f.core.addQuestion({runId:run.id,nativeId:'q2',prompt:'Continue?'});f.restart();assert.equal(f.core.snapshot().questions.find(q=>q.id===pending.id)?.status,'expired');assert.throws(()=>f.core.answerQuestion(pending.id,'yes'),{code:'REQUEST_EXPIRED'});
});

for (const first of ['question', 'approval'] as const) {
  test(`a run resumes after the last pending request (${first} answered first)`, t => {
    const f = fixture(t);
    const run = f.queue(f.task());
    f.core.claimNext();
    const question = f.core.addQuestion({ runId: run.id, nativeId: 'question', prompt: 'Which label?' });
    const approval = f.core.addApproval({ runId: run.id, nativeId: 'approval', kind: 'file', prompt: 'Save?', options: ['yes', 'no'] });
    const other = f.queue(f.task());
    f.core.claimNext();
    f.core.addQuestion({ runId: other.id, nativeId: 'question', prompt: 'Another task?' });
    const answer = {
      question: () => f.core.answerQuestion(question.id, 'blue'),
      approval: () => f.core.answerApproval(approval.id, 'yes'),
    };
    answer[first]();
    assert.equal(f.core.getRun(run.id).status, 'waiting_user');
    answer[first === 'question' ? 'approval' : 'question']();
    assert.equal(f.core.getRun(run.id).status, 'running');
    assert.equal(f.core.getRun(other.id).status, 'waiting_user');
    assert.throws(answer[first], { code: 'REQUEST_EXPIRED' });
    f.restart();
    assert.equal(f.core.getRun(run.id).status, 'unverified');
    assert.equal(f.core.snapshot().questions.find(q => q.id === question.id)?.status, 'answered');
  });
}

test('startup expires v0.2.0 pending requests on already unverified runs without touching answers or stop evidence', t => {
  const f = fixture(t);
  const run = f.queue(f.task());
  f.core.claimNext();
  const question = (nativeId: string) => f.core.addQuestion({ runId: run.id, nativeId, prompt: 'Question?' });
  const approval = (nativeId: string) => f.core.addApproval({ runId: run.id, nativeId, prompt: 'Approve?', kind: 'edit', options: ['allow'] });
  const answeredQuestion = f.core.answerQuestion(question('answered-q').id, 'Recorded answer');
  const answeredApproval = f.core.answerApproval(approval('answered-a').id, 'allow');
  const pendingQuestion = question('old-q');
  const pendingApproval = approval('old-a');
  f.core.requestStop(run.taskId);
  f.core.recordEvent({ id: 'lost', runId: run.id, source: 'system', type: 'run.unverified', status: 'unverified',
    text: 'Original native transport disconnected.', evidence: 'Original stop was not confirmed.' });
  const before = f.core.snapshot();
  const legacy = new Store(join(f.dir, 'state.sqlite'));
  try {
    legacy.transaction(() => { legacy.put('questions', pendingQuestion); legacy.put('approvals', pendingApproval); });
  } finally { legacy.close(); }
  for (let i = 0; i < 2; i++) {
    const state = f.restart().snapshot();
    assert.deepEqual(state.questions, [answeredQuestion, { ...pendingQuestion, status: 'expired' }]);
    assert.deepEqual(state.approvals, [answeredApproval, { ...pendingApproval, status: 'expired' }]);
    assert.deepEqual(state.tasks, before.tasks);
    assert.deepEqual(state.runs, before.runs);
    assert.deepEqual(state.commands, before.commands);
    assert.deepEqual(state.events, before.events);
  }
});

test('verified recovery can track the original run while explicit stop freezes remain intact',t=>{
  const f=fixture(t);const task=f.task();const run=f.queue(task);f.core.claimNext();
  f.core.recordEvent({id:'accepted-session',runId:run.id,type:'accepted',source:'tool',text:'Native accepted',status:'accepted',nativeSessionId:'session-original'});f.restart();
  assert.throws(()=>f.core.reconcileRun({runId:run.id,status:'running',evidence:'Inspected live session',nativeSessionId:'different'}),{code:'IDENTITY_MISMATCH'});
  f.core.reconcileRun({runId:run.id,status:'running',evidence:'Inspected original live session',nativeSessionId:'session-original'});assert.equal(f.core.getTask(task.id).frozen,false);
  f.core.requestStop(task.id);f.restart();assert.equal(f.core.getRun(run.id).status,'unverified');
  f.core.reconcileRun({runId:run.id,status:'running',evidence:'Original process is still running',nativeSessionId:'session-original'});assert.equal(f.core.getTask(task.id).frozen,true);assert.equal(f.core.getTask(task.id).freezeReason,'stop');
});

test('registering a new Git baseline preserves existing project and task snapshots',t=>{
  const f=fixture(t);const task=f.task();const run=f.queue(task);
  assert.equal(f.core.addProject({name:'Same project',path:f.project.path,baseCommit:f.project.baseCommit}).id,f.project.id);
  const updated=f.core.addProject({name:'New baseline',path:f.project.path,baseCommit:'e'.repeat(40)});
  assert.notEqual(updated.id,f.project.id);assert.equal(f.core.getTask(task.id).projectId,f.project.id);assert.equal(f.core.getRun(run.id).context.project.baseCommit,'a'.repeat(40));assert.equal(f.core.snapshot().projects.length,2);
});
