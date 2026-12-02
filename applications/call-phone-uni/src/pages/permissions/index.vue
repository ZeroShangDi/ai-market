<template><view class="page"><MobileHeader title="权限设置" back-icon-name="chevron-left"/><view v-for="group in groups" :key="group.title" class="permission-group"><text class="group-title">{{group.title}}</text><ReadinessCard v-for="item in group.ids.map(id=>items.find(i=>i.id===id)).filter(Boolean)" :key="item.id" :title="item.label" :state="item.status==='已允许'||item.status==='已开启'?'ready':isNative?'action':'unknown'" :status="isNative?item.status:'App 内可用'" :action="isNative?'去设置':undefined" :description="descriptions[item.id]" @action="act(item.id)"/></view><view v-if="isNative"><button size="mini" :disabled="checkingOperator" @click="checkOperator">检查无障碍读取</button><text v-if="operatorResult" role="status">{{operatorResult}}</text><view class="control-row"><text>手机控制 · {{controlState.status}}</text><button size="mini" @tap="toggleControl">{{controlState.enabled?'停止控制':'开启控制'}}</button><button size="mini" @tap="openControlTest">控制测试页</button></view></view><text v-if="error" class="error" role="alert">{{error}}</text></view></template>
<script setup lang="ts">
import {Operator} from '@/modules/mobile-control/operator/index.mjs';
import {NativeDriver} from '@/modules/mobile-control/operator/native-driver';
import {controlState,controlDesktops,startMobileControl,stopMobileControl} from '@/modules/mobile-control/transport';
import {operatorReady} from '@/uni_modules/portable-operator';
import {ref} from 'vue';import {phoneCapability} from '@/native/phone';import ReadinessCard from '@/components/ReadinessCard.vue';
const isNative=typeof plus!=='undefined';
const groups=[{title:'基础权限',ids:['camera','notifications','install']},{title:'拨号与通话',ids:['phone','phoneState','callLog','recording','files']},{title:'高级权限',ids:['microphone','overlay','battery','accessibility']}];import {onShow} from '@dcloudio/uni-app';import MobileHeader from '@/components/MobileHeader.vue';
import {permissionGranted,requestRuntimePermissions,openSystemSettings,batteryUnrestricted} from '@/modules/device-readiness';
import {bridge,allFilesGranted,specialPermission,sdkVersion} from '@/modules/device-readiness/android';import {openOverlaySettings,mobilePet,refreshMobilePet} from '@/modules/mobile-pet';
const descriptions:Record<string,string>={microphone:'用于语音对话和宠物语音。',files:'用于访问手机中的录音文件；普通聊天不需要开启。',recording:'通话自动录音由手机拨号器提供，请在电话应用设置中手动开启。支持的机型通过拨号插件检查开关。',overlay:'让手机宠显示在其他应用上方。',accessibility:'用于让桌面 Agent 操作手机界面，需要手动开启本应用的服务。',battery:'减少系统对后台语音的限制；自启动仍需按手机系统单独设置。',install:'用于安装下载完成的 App 更新。'};
const items=ref<any[]>([]),error=ref('');const state=(v:boolean|null)=>v===null?'请在 Android App 中检查':v?'已允许':'未允许';
function accessibility(){const a=bridge();if(!a)return '请在 Android App 中检查';try{const context=a.runtimeMainActivity(),manager=a.invoke(context,'getSystemService','accessibility');const installed=a.invoke(manager,'getInstalledAccessibilityServiceList'),enabled=a.invoke(manager,'getEnabledAccessibilityServiceList',-1);const pkg=a.invoke(context,'getPackageName');let own=0,on=0;for(const [list,isEnabled] of [[installed,false],[enabled,true]]){for(let i=0;i<a.invoke(list,'size');i++){const info=a.invoke(a.invoke(list,'get',i),'getResolveInfo');const service=a.getAttribute(info,'serviceInfo');if(a.getAttribute(service,'packageName')===pkg){if(isEnabled)on++;else own++;}}}return !own?'当前包未集成无障碍服务':on?(operatorReady()?'已开启':'服务未连接'):'未开启';}catch{return '状态未知，请在系统设置中核对';}}
const runtimePermissions:Record<string,string>={microphone:'RECORD_AUDIO',camera:'CAMERA',phone:'CALL_PHONE',phoneState:'READ_PHONE_STATE',callLog:'READ_CALL_LOG'};
function notificationStatus(){const sdk=sdkVersion();if(!sdk)return null;if(sdk>=33)return permissionGranted('android.permission.POST_NOTIFICATIONS');return specialPermission('通知',a=>a.invoke(a.invoke(a.runtimeMainActivity(),'getSystemService','notification'),'areNotificationsEnabled'));}
function installStatus(){const sdk=sdkVersion();if(!sdk)return null;if(sdk<26)return true;return specialPermission('安装未知应用',a=>a.invoke(a.invoke(a.runtimeMainActivity(),'getPackageManager'),'canRequestPackageInstalls'));}
async function refresh(){await refreshMobilePet();let recording:boolean|null=null;try{recording=await phoneCapability.recordingConfigured();}catch{/* Preserve unknown when the plugin cannot verify. */}items.value=[...Object.entries(runtimePermissions).map(([id,permission])=>({id,label:({microphone:'麦克风',camera:'相机',phone:'拨打电话',phoneState:'电话状态',callLog:'通话记录'})[id],status:state(permissionGranted('android.permission.'+permission))})),{id:'recording',label:'通话自动录音',status:recording===null?'请在电话设置中核对':recording?'已开启':'未开启'},{id:'files',label:'录音文件访问',status:state(allFilesGranted())},{id:'overlay',label:'悬浮窗',status:state(mobilePet.permission)},{id:'notifications',label:'通知权限',status:state(notificationStatus())},{id:'battery',label:'电池优化',status:state(batteryUnrestricted())},{id:'install',label:'安装未知应用',status:state(installStatus())},{id:'accessibility',label:'无障碍权限',status:accessibility()}];}
async function act(id:string){error.value='';try{if(id==='recording'){if(phoneCapability.available()){try{phoneCapability.openRecordingSettings();return;}catch{/* Fall back to manual instructions. */}}uni.showModal({title:'通话自动录音',content:'请打开手机自带的电话应用，在设置中查找“通话录音”或“自动录音”。不同机型入口不同，部分机型不支持。',showCancel:false});return;}if(runtimePermissions[id])await requestRuntimePermissions(['android.permission.'+runtimePermissions[id]]);else if(id==='overlay')await openOverlaySettings();else if(id==='notifications'&&sdkVersion()>=33)await requestRuntimePermissions(['android.permission.POST_NOTIFICATIONS']);else openSystemSettings(id==='files'?'files':id==='install'?'install':id==='notifications'?'notifications':id==='accessibility'?'accessibility':'battery');await refresh();}catch{error.value='无法完成设置，请在手机系统设置中手动开启';}}

const checkingOperator=ref(false),operatorResult=ref('');
async function checkOperator(){
  if(checkingOperator.value)return;
  checkingOperator.value=true;
  operatorResult.value='';
  let stage='SERVICE_CHECK_ERROR';
  try{
    const driver=new NativeDriver();
    if(!driver.available()){operatorResult.value='读取失败 · ACCESSIBILITY_UNAVAILABLE';return;}
    stage='OBSERVE_CALL_ERROR';
    const result=await new Operator(driver).execute({operation:'observe',arguments:{}});
    operatorResult.value=result.status==='completed'
      ? `读取成功 · ${result.data.nodes.length} 个节点`
      : `读取失败 · ${result.error?.code ?? result.status}`;
  }catch{operatorResult.value=`读取失败 · ${stage}`;}
  finally{checkingOperator.value=false;}
}

function openControlTest(){uni.navigateTo({url:'/pages/control-test/index'});}
async function enableControl(index:number){
 const binding=controlDesktops()[index];if(!binding)return;
 try{await startMobileControl(binding);}catch(cause){
  const serviceUnavailable=cause instanceof Error&&cause.message==='ACCESSIBILITY_UNAVAILABLE';
  uni.showToast({title:serviceUnavailable?'无障碍服务未连接':'手机控制启动失败，请重试',icon:'none'});
 }
}
function toggleControl(){
 if(controlState.enabled){void stopMobileControl();return;}
 const list=controlDesktops();
 if(!list.length){uni.showToast({title:'请先扫码连接电脑',icon:'none'});return;}
 uni.showModal({title:'开启手机控制',content:'允许所选电脑通过无障碍读取并操作手机界面。可随时在此停止。',success:result=>{
  if(!result.confirm)return;
  if(list.length===1){void enableControl(0);return;}
  uni.showActionSheet({itemList:list.map(item=>item.desktopName||item.name),success:result=>void enableControl(result.tapIndex)});
 }});
}
onShow(()=>{void refresh();});
</script><style scoped>.page{box-sizing:border-box;max-width:500px;min-height:100vh;margin:auto;background:#f5f6fa;padding:12px 20px calc(32px + env(safe-area-inset-bottom))}.control-row{margin-top:16px;display:flex;flex-wrap:wrap;gap:8px;align-items:center;font-size:13px}.permission-group{margin-top:28px}.group-title{display:block;font-size:13px;font-weight:500;color:#8b94a5;letter-spacing:1px;margin:0 0 12px 4px}.error{display:block;color:#b44343;margin-top:15px}</style>
