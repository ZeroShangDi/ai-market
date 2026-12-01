<template>
 <view class="page">
  <MobileHeader title="无障碍测试" back-icon-name="chevron-left" />
  <view class="status"><text>手机控制 · {{controlState.status}}</text><button v-if="controlState.enabled" size="mini" @tap="stop">停止控制</button></view>
  <view class="card">
   <text id="control-click-result">点击计数：{{clicks}}</text>
   <button id="control-click" @tap="clicks++">测试点击</button>
   <text id="control-long-result">长按计数：{{longClicks}}</text>
   <button id="control-long" @longpress="longClicks++">测试长按</button>
   <input id="control-text" v-model="input" placeholder="测试输入框" />
   <text id="control-text-result">输入结果：{{input||'空'}}</text>
   <input id="control-password" v-model="password" password placeholder="密码拒绝测试框" />
  </view>
  <scroll-view id="control-scroll" class="scroll" scroll-y @scroll="onScroll">
   <view v-for="n in 24" :key="n" class="scroll-item">滚动测试第 {{n}} 项</view>
  </scroll-view>
  <text id="control-scroll-result">滚动位置：{{scrollTop}}</text>
  <button id="control-reset" @tap="reset">重置测试数据</button>
 </view>
</template>
<script setup lang="ts">
import {ref} from 'vue';
import MobileHeader from '@/components/MobileHeader.vue';
import {controlState,stopMobileControl} from '@/modules/mobile-control/transport';
const clicks=ref(0),longClicks=ref(0),input=ref(''),password=ref(''),scrollTop=ref(0);
function onScroll(event:any){scrollTop.value=Math.round(event.detail.scrollTop||0);}
function reset(){clicks.value=0;longClicks.value=0;input.value='';password.value='';}
function stop(){void stopMobileControl();}
</script>
<style scoped>
.page{max-width:500px;margin:auto;padding:0 16px 24px}.status{display:flex;align-items:center;gap:10px;font-size:13px;color:#667085}.card{display:flex;flex-direction:column;gap:12px;margin:16px 0;padding:16px;background:white;border-radius:12px}.card button{width:100%;font-size:15px}.card input{border:1px solid #d0d5dd;border-radius:8px;height:40px;padding:0 10px}.scroll{height:210px;background:white;border:1px solid #d0d5dd;border-radius:10px}.scroll-item{height:48px;padding:14px;border-bottom:1px solid #eee}text{font-size:14px}
</style>
