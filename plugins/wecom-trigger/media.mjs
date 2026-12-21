import { createRequire } from 'node:module'
import { basename } from 'node:path'
const require = createRequire(import.meta.url)
const MiB=1024*1024
export function parse(b) {
  const texts=[], files=[]
  function visit(item, quote=false) {
    const type=item?.msgtype, part=item?.[type]
    if(type==='mixed') return part.msg_item.forEach(p=>visit(p,quote))
    if(type==='text'||type==='voice') {
      if(part.content?.trim()) texts.push((quote?'引用内容：':'')+part.content.trim())
    } else if(['image','file','video'].includes(type)&&part?.url?.startsWith('https://')) {
      files.push({type,url:part.url,key:part.aeskey,name:part.filename})
    } else throw Error('UNSUPPORTED')
  }
  if(b.quote) visit(b.quote,true)
  visit(b)
  if(files.length>8 || (!texts.length&&!files.length)) throw Error('INVALID_MESSAGE')
  return {text:texts.join('\n'),files,kind:b.msgtype==='voice'?'voiceText':files.length?'file':'text'}
}

export function attachment(f,{buffer,filename}) {
  if(!buffer.length||buffer.length>20*MiB) throw Error('INVALID_FILE')
  const image=buffer.subarray(0,8).toString('hex')
  const ext=image.startsWith('ffd8ff')?'jpg':image==='89504e470d0a1a0a'?'png':image.startsWith('47494638')?'gif':buffer.toString('ascii',8,12)==='WEBP'?'webp':''
  const name=basename(f.name||filename||'attachment').replace(/[\x00-\x1f\\]/g,'_').slice(-160)
  return {name:ext?'image.'+ext:name,mime:ext?'image/'+(ext==='jpg'?'jpeg':ext):f.type==='video'?'video/mp4':'application/octet-stream',data:buffer.toString('base64')}
}

export function encode(buf) {
  if(buf.toString('ascii',0,4)!=='RIFF'||buf.toString('ascii',8,12)!=='WAVE') return
  let rate
  for(let i=12;i+8<=buf.length;) {
    const tag=buf.toString('ascii',i,i+4), n=buf.readUInt32LE(i+4)
    i+=8
    if(i+n>buf.length) return
    if(tag==='fmt '&&n>=16&&buf.readUInt16LE(i)===1&&buf.readUInt16LE(i+2)===1&&buf.readUInt16LE(i+14)===16) rate=buf.readUInt32LE(i+4)
    if(tag==='data'&&rate>=8000&&rate<=96000&&n<=rate*120&&n%2===0) {
      const samples=new Float32Array(n/2)
      for(let k=0;k<samples.length;k++) samples[k]=buf.readInt16LE(i+k*2)/32768
      let amr
      const prev=global.self
      try {
        global.self={postMessage:x=>{amr=Buffer.from(x.amr)}}
        require('benz-amr-recorder/src/amrnb.js')()
        self.onmessage({data:{command:'encode',samples,sampleRate:rate}})
        if(amr?.toString('ascii',0,6)==='#!AMR\n') return amr
      } finally { if(prev===undefined) delete global.self; else global.self=prev }
    }
    i+=n+(n%2)
  }
}

export function outbound(file,buffer) {
  let type='file', filename=file.name
  if(file.mime==='audio/wav'&&filename==='reply.wav') {
    try {
      const amr=encode(buffer)
      if(amr) {buffer=amr;filename='reply.amr';type='voice'}
    } catch {}
  }
  if(/^image\/(png|jpeg|gif)$/.test(file.mime)&&buffer.length<=10*MiB) type='image'
  if(file.mime==='video/mp4'&&buffer.length<=10*MiB) type='video'
  if(file.mime==='audio/amr'&&buffer.length<=2*MiB) type='voice'
  return {type,filename,buffer}
}
export function split(text) {
  const out=[]
  let s='', n=0
  for(const ch of text) {
    const size=Buffer.byteLength(ch)
    if(n+size>20480){out.push(s);s='';n=0}
    s+=ch;n+=size
  }
  if(s)out.push(s)
  return out
}
