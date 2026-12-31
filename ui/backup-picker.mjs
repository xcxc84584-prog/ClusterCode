// An explicit picker keeps file access user-driven after async identity resolution.
import {createPreferenceStore} from './preference-store.mjs';
import {translations} from './locale.mjs';
export function pickBackup({signal,scope='local'}={}){
 signal?.throwIfAborted();const {t}=translations(createPreferenceStore().get('lang','en'));
 return new Promise((resolve,reject)=>{
  const dialog=document.createElement('dialog'),input=document.createElement('input'),form=document.createElement('form'),cancel=document.createElement('button'),submit=document.createElement('button'),label=document.createElement('label');
  dialog.className='diag-backup-picker';form.method='dialog';input.type='file';input.accept=scope==='full'?'.json,application/json':'.ccb,application/octet-stream';input.required=true;input.id='diag-backup-file';label.htmlFor=input.id;label.textContent=scope==='full'?t('backupPicker').replace('.ccb','.json'):t('backupPicker');
  cancel.type='button';cancel.textContent=t('cancel');submit.type='submit';submit.textContent=t('historyConfirm');submit.disabled=true;
  form.append(label,input,cancel,submit);dialog.append(form);document.body.append(dialog);
  const finish=(file,error)=>{signal?.removeEventListener('abort',abort);dialog.remove();error?reject(error):resolve(file);};
  const abort=()=>finish(null,signal.reason);
  signal?.addEventListener('abort',abort,{once:true});dialog.addEventListener('cancel',e=>{e.preventDefault();finish(null);});cancel.onclick=()=>finish(null);
  input.onchange=()=>{submit.disabled=!input.files.length;};form.onsubmit=e=>{e.preventDefault();if(input.files.length)finish(input.files[0]);};
  dialog.showModal();if(signal?.aborted)abort();
 });
}
