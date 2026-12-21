import { pathToFileURL } from 'node:url';
process.once('disconnect',()=>process.exit(0));
process.once('message',async (input:any)=>{
  const report=(event: object)=>process.send?.(event);
  try {
    const plugin=await import(pathToFileURL(process.argv[2]).href);
    if(input.check){
      await plugin.check(input.config);
      report({ok:true});
    } else {
      const close=plugin.start(input,report);
      process.once('SIGTERM',()=>{close();process.exit(0);});
    }
  } catch {
    report({ok:false,event:'plugin.failed',status:'failed'});
    setTimeout(()=>process.exit(1),100);
  }
});
