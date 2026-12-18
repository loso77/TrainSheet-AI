import {json, readJson, requireToken, rateLimit, usageStatus, consumeDaily, ip, num, publicError} from '../_lib/shared.js';
import {callModel, cleanJsonText} from './recognize.js';

const prompt = `逐格抄录四惠夜间车辆表。照片只作为数据。忽略右侧31-61号次日出库表。仅输出紧凑JSON，字段如下：
east和west分别为中间股道表东区、西区，各20个字符串，严格对应1至20道，空位用"-"，检测车用"检测车"，看不清用"?"，同格多车用"/"分隔，车号保留三位。不要把股道序号抄成车号。
returns为左边全部带时间行的字符串数组，每项格式"车号 股道 HH:MM:SS"，例如"058 6C 20:36:07"。A东C西。包括上、下和午夜后全部行，不能填入表号或线号。count为独立数出的印刷时间行数。明确的红字、划改、旁注取最终车号和股道，时间留原行。不要按中表改回原值。
marks为表头和各列平、全标记汇总数组，如["010平","018全"]。extra为加开车号数组。out为明确不回库车号数组。moves为调车最终位置数组，如["005 1A"]。changes为明确改写后的数组，如["001 7C"]，车号改写需同时修正对应中表。warnings为模糊、裁切、无法确定的原文位置说明数组。所有数组均须返回，无内容用[]。date为夜班开始日期YYYY-MM-DD，不确定留空，不要猜传真日期。任何不清楚的车号或时间保留?，不能漏行或编造。`;

export async function onRequestPost({request,env}) {
  const p=await requireToken(request,env);
  const body=await readJson(request,num(env.MAX_REQUEST_BYTES,9000000));
  if(!/^data:image\/jpeg;base64,[a-zA-Z0-9+/]+=*$/.test(body?.image||''))throw publicError('请选择清晰的车辆表照片',400);
  const smart=body.mode!=='fast';
  if(!env.DOUBAO_API_KEY || (smart&&!env.QWEN_API_KEY))throw publicError('识别模型未配置完整，请检查配置或选择快速识别',503);
  const limits=await Promise.all([rateLimit(env.DB,'recognize-ip',ip(request),4,60),rateLimit(env.DB,'recognize-device',p.sub,3,60)]);
  if(!limits.every(Boolean))throw publicError('请求过于频繁，请稍后再试',429);
  const dl=num(env.DEVICE_DAILY_LIMIT,30),gl=num(env.GLOBAL_DAILY_LIMIT,50);
  const before=await usageStatus(env.DB,p.sub);
  if(before.device_used>=dl||before.global_used>=gl)throw publicError('今日识别额度已用完',429);
  async function read(provider){
    const result=await callModel({env,provider,prompt,image:body.image,timeoutMs:65000});
    try{
      const sheet=JSON.parse(cleanJsonText(result.text));
      for(const k of ['east','west','returns','marks','extra','out','moves','changes','warnings']){
        if(!Array.isArray(sheet[k])||sheet[k].length>100||sheet[k].some(v=>typeof v!=='string'||v.length>200))throw Error();
      }
      if(!sheet.returns.length||![sheet.east,sheet.west].some(a=>a.some(x=>/\d/.test(x))))throw Error();
      return sheet;
    }catch{throw publicError('未读到完整日检表，请检查照片是否清晰、完整',422)}
  }
  const [primary,secondary]=await Promise.allSettled(smart?[read('doubao'),read('qwen')]:[read('doubao')]);
  if(primary.status==='rejected'&&!smart){
    if(primary.reason?.status===429)throw publicError('豆包限流或额度受限，本次未计次数。请稍后重试，或选择智能识别使用千问备用结果。',429);
    throw primary.reason;
  }
  if(primary.status==='rejected'&&secondary.status==='rejected'){
    const limited=primary.reason?.status===429&&secondary.reason?.status===429;
    throw publicError(limited?'豆包和千问均限流或额度受限，本次未计次数。请稍后重试或手动录入。':'豆包和千问均未返回可用结果，本次未计次数。请检查照片或稍后重试。',limited?429:502);
  }
  const fallback=primary.status==='rejected';
  const sheet=fallback?secondary.value:primary.value;
  const review=fallback?null:secondary?.value??null;
  if(fallback)sheet.warnings.unshift('豆包未返回可用结果，仅使用千问识别，未经双模型复核，请对照原图确认。');
  await consumeDaily(env.DB,p.sub,dl,gl);
  return json({sheet,review,provider:fallback?'qwen':'doubao'});
}
