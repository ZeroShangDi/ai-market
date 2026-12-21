import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {collectOutputs} from '../dist/outputs.js'
import {waitForSession} from '../dist/agent-control.js'

test('only new linked regular files in the workspace can be returned',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'outputs-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  fs.writeFileSync(path.join(dir,'note.txt'),'text')
  fs.symlinkSync('note.txt',path.join(dir,'alias.txt'))
  fs.writeFileSync(path.join(dir,'secret.txt'),'excluded')
  const text='[a](<note.txt>) [b](alias.txt) [c](secret.txt) [d](../outside.txt)'
  assert.deepEqual(collectOutputs(dir,text,0).map(x=>x.name),['note.txt'])
  assert.deepEqual(collectOutputs(dir,text,Date.now()+1000),[])
})
test('pending input is explicitly resolved before a follow-up takes its baseline',async()=>{
  let pending=true
  const control={readSession:async()=>({waitingForInput:pending,pendingInput:pending?{kind:'approval',id:'p'}:undefined}),
    respond:async(s,id,response)=>{assert.deepEqual([s,id,response],['ds','p',{decision:'decline'}]);pending=false}}
  const view=await waitForSession(control,'ds',3000,undefined,async()=>({decision:'decline'}))
  assert.equal(view.waitingForInput,false)
})

test('transient read failure after acceptance resumes observation',async()=>{
  const {waitForReply,AgentControlError}=await import('../dist/agent-control.js')
  let calls=0
  const result=await waitForReply({readSession:async()=>{
    if(++calls===1)throw new AgentControlError('offline')
    return {answer:{fingerprint:'new',complete:true,text:'ok'}}
  }},'s','old')
  assert.equal(result.answer.text,'ok')
  assert.equal(calls,2)
})

test('restored question must finish its original turn before the next message',async()=>{
  let answered=false, reads=0
  const control={
    respond:async()=>{answered=true},
    readSession:async()=>({
      waitingForInput:!answered,
      pendingInput:answered?undefined:{id:'old',kind:'question'},
      answer:{fingerprint:'old-turn',complete:++reads>=3,text:'previous result'}
    })
  }
  const view=await waitForSession(control,'ds',3000,AbortSignal.timeout(5000),async()=>({answers:{q:['yes']}}))
  assert.equal(view.answer.complete,true)
  assert.equal(reads,3)
})
