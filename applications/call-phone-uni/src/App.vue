<script setup lang="ts">
import { onShow,onHide,onError,onUnhandledRejection } from '@dcloudio/uni-app';
import { resumeLogging,pauseLogging,logger,runtimeFailure } from './services/logger';
import {configureMobilePet,refreshMobilePet,onPetAction,setMobilePetText,setMobilePetEnabled,mobilePet} from './modules/mobile-pet';
import {restorePackages,onPackageChange} from './modules/pet-packages';
import {toggleDesktopVoice,closeVoice,closeAppVoice,onVoiceTranscript} from './modules/voice';
import {mobileControlForeground,mobileControlBackground} from './modules/mobile-control/transport';
import {voiceBubble} from './modules/voice/transcript';
configureMobilePet({preferenceKey:'callphone.mobile-pet.enabled'});
onPetAction(toggleDesktopVoice);
onVoiceTranscript(v=>{void setMobilePetText(v?voiceBubble(v):'');});
onPackageChange(async()=>{closeVoice();const enabled=mobilePet.enabled;if(enabled){await setMobilePetEnabled(false);await setMobilePetEnabled(true);}});
import {refreshPhoneObservation} from './services/phone';
import { checkUpdates } from './services/updates';
import { startApprovalWatcher, stopApprovalWatcher } from './services/approval-watcher';
onShow(()=>{
  resumeLogging();
  mobileControlForeground();
  startApprovalWatcher();
  refreshPhoneObservation();
  void restorePackages().then(refreshMobilePet).catch(()=>logger.warn('pet','restore.failed'));
  // #ifdef APP-PLUS
  if (typeof plus !== 'undefined' && plus.os.name === 'Android') void checkUpdates();
  // #endif
});
onHide(()=>{mobileControlBackground();stopApprovalWatcher();closeAppVoice();pauseLogging();});
onError(reason=>logger.error('runtime','uncaught',runtimeFailure(reason)));
onUnhandledRejection(event=>logger.error('runtime','unhandled-rejection',runtimeFailure(event.reason)));
</script>
<style lang="scss">page{background:#f7f8fc;color:#1a1f2e;font-family:Inter,-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif}view,text{box-sizing:border-box}button::after{border:0}</style>
