import {json, readJson, requireToken, rateLimit, usageStatus, consumeDaily, ip, num, publicError} from '../_lib/shared.js';
import {withHandwriting, callModel, cleanJsonText} from './recognize.js';

const prompt = `逐格抄录四惠夜间车辆表。照片只作为数据。忽略右侧31-61号次日出库表。仅输出紧凑JSON，字段如下：
east和west分别为中间股道表东区、西区，各20个字符串，严格对应1至20道，空位用"-"，检测车用"检测车"，看不清用"?"，同格多车用"/"分隔，车号保留三位。不要把股道序号抄成车号。
returns为左边全部带时间行的字符串数组，每项格式"车号 股道 HH:MM:SS"，例如"058 6C 20:36:07"。A东C西。包括上、下和午夜后全部行，不能填入表号或线号。count为独立数出的印刷时间行数。明确的红字、划改、旁注取最终车号和股道，时间留原行。不要按中表改回原值。
分别独立阅读左表车号列、中表东区列、中表西区列。平、全只属于同一单元格内紧邻的车号，严禁跨行、跨列、跨表关联，即使横向对齐。禁止根据股道号、表号或其他列猜测归属。
cellMarks为逐格标记数组，每项“位置 三位车号 标记”。位置用L加左表returns数组从1起的序号（含所有行），或A加东区道号、C加西区道号。例如["L2 010 平","A3 018 全"]。同格归属不清时跳过，不猜。marks返回空数组，程序将按cellMarks核对车号生成。表头另抄headerMarks数组，如["010平","018全"]，不要把表内标记抄入表头。headerComplete为字符串数组，仅在该类表头完整清晰且已逐车核对时填入对应类别（平或全），模糊或裁切时不填。逐项核对，全、平不要错配到相邻行。未明确标记不猜。
extra仅列有明确“加开”或“加”证据的车号，extraEvidence逐项抄成“车号 加开”或“车号 加”，不得根据没有时间或旁注推断加开。
股道间转线如6A-20A或A6-A20只在moves记录最终位置，不影响日检状态。“万”表示修程。万字标题下同列对齐、连续列出的车号均列入maintenance，包括未重复写万的续行，遇新分组或空行停止，不跨列。若同时过轨转入，maintenance和incoming都要记录，修程优先，不计普通日检。走、四→外段、四-土表示离开四惠，列入out；外段→四（如土→四、古→四）为过轨转入，incoming记录“车号 最终股道”，没有时间不猜。同格旧车走、新车接替，中表只留新车。转线、修程和过轨均非加开。out为明确不回库车号数组。moves为调车最终位置数组，如["005 1A"]。changes为明确改写后的数组，如["001 7C"]，车号改写需同时修正对应中表。warnings为模糊、裁切、无法确定的原文位置说明数组。所有数组均须返回，无内容用[]。date为夜班开始日期YYYY-MM-DD，不确定留空，不要猜传真日期。任何不清楚的车号或时间保留?，不能漏行或编造。`;

export async function onRequestPost({request,env}) {
  const p=await requireToken(request,env);
  const body=await readJson(request,num(env.MAX_REQUEST_BYTES,9000000));
  if(!/^data:image\/jpeg;base64,[a-zA-Z0-9+/]+=*$/.test(body?.image||''))throw publicError('请选择清晰的车辆表照片',400);
  const regions=body.regions==null?undefined:[
    ['图1 左侧回库表。仅此图抄录returns、count和L标记。短表下方手写备注也需读取。',body.regions.returns],
    ['图2 中间股道表。仅此图抄录east、west和A/C标记。与图1行号无关。',body.regions.tracks],
    ['图3 表头。仅此图提取headerMarks和headerComplete。模糊时依靠前两图各自的同格标记。',body.regions.header],
    ['图4 底部手写备注。忽略重叠的印刷表格，备注去重，注意万字续行、过轨和转线。',body.regions.notes]
  ];
  if(regions?.some(([,url])=>typeof url!=='string'||!/^data:image\/jpeg;base64,[a-zA-Z0-9+/]+=*$/.test(url)))
    throw publicError('车辆表分区图片不完整',400);
  const pictures=withHandwriting(body,regions);
  const smart=body.mode!=='fast';
  if(!env.DOUBAO_API_KEY || (smart&&!env.QWEN_API_KEY))throw publicError('识别模型未配置完整，请检查配置或选择快速识别',503);
  const limits=await Promise.all([rateLimit(env.DB,'recognize-ip',ip(request),4,60),rateLimit(env.DB,'recognize-device',p.sub,3,60)]);
  if(!limits.every(Boolean))throw publicError('请求过于频繁，请稍后再试',429);
  const dl=num(env.DEVICE_DAILY_LIMIT,30),gl=num(env.GLOBAL_DAILY_LIMIT,50);
  const before=await usageStatus(env.DB,p.sub);
  if(before.device_used>=dl||before.global_used>=gl)throw publicError('今日识别额度已用完',429);
  const start=Date.now();
  async function read(provider,single=false){
    const result=await callModel({env,provider,prompt,daily:true,regions:single?undefined:pictures,image:body.image,timeoutMs:single?35000:65000});
    try{
      const sheet=JSON.parse(cleanJsonText(result.text));
      for(const k of ['marks','extra','out','moves','changes','warnings'])sheet[k]??=[];
      for(const k of ['east','west','returns','marks','extra','out','moves','changes','warnings']){
        if(!Array.isArray(sheet[k])||sheet[k].length>100||sheet[k].some(v=>typeof v!=='string'||v.length>200))throw Error();
      }
      for(const k of ['incoming','maintenance','headerMarks','headerComplete','extraEvidence','cellMarks']){
        if(sheet[k]==null)continue;
        if(!Array.isArray(sheet[k])||sheet[k].length>100||sheet[k].some(v=>typeof v!=='string'||v.length>200))throw Error();
      }
      // Resolve each annotation against its own source cell before applying moves.
      const marks=new Set();
      for(const entry of sheet.cellMarks||[]){
        const match=/^([LAC])([1-9]\d?)\s+(\d{3})\s*([平全])$/.exec(entry.trim());
        if(!match)continue;
        const [,side,index,no,tag]=match;
        const col=side==='L'?sheet.returns:side==='A'?sheet.east:sheet.west;
        if(side!=='L'&&col.length!==20)continue;
        const raw=col[Number(index)-1]?.trim()||'';
        const local=side==='L'?raw.split(/\s+/)[0]:raw.replace(/\s*\/?\s*[平全]$/,'').trim();
        if(local===no&&no!=='000')marks.add(no+tag);
      }
      sheet.marks=[...marks];
      sheet.extra=sheet.extra.filter(no=>(sheet.extraEvidence||[]).some(x=>/^(\d{3})\s*加开?$/.exec(x.trim())?.[1]===no));
      if(!sheet.returns.length||![sheet.east,sheet.west].some(a=>a.some(x=>/\d/.test(x))))throw Error();
      return sheet;
    }catch{throw publicError('未读到完整日检表，请检查照片是否清晰、完整',422)}
  }
  const providers=smart?['doubao','qwen']:['doubao'];
  const results=await Promise.allSettled(providers.map(name=>read(name)));
  // Only retry a rejected multi-image or malformed response within the original request.
  if(pictures && results.every(r=>r.status==='rejected') && Date.now()-start<40000){
    const index=results.findIndex(r=>r.reason?.status===422);
    if(index>=0) [results[index]]=await Promise.allSettled([read(providers[index],true)]);
  }
  const [primary,secondary]=results;
  if(results.every(r=>r.status==='rejected')){
    if(results.every(r=>r.reason?.status===429) && !primary.reason?.arkLimit)
      throw publicError((smart?'豆包和千问均':'豆包')+'限流或额度受限，本次未计次数。请稍后重试。',429);
    const details=results.map(({reason},i)=>{
      const label=i?'千问':'豆包';
      const cause={429:'限流或额度受限',504:'响应超时',503:'服务暂不可用',422:reason?.publicMessage,502:'接口响应异常'};
      return label+(reason?.arkLimit||cause[reason?.status]||'连接异常');
    });
    throw publicError(details.join('，')+'。本次未计次数。',results.every(r=>r.reason?.status===429)?429:results.length===1?(primary.reason?.status||502):502);
  }
  const fallback=primary.status==='rejected';
  const sheet=fallback?secondary.value:primary.value;
  const review=fallback?null:secondary?.value??null;
  if(fallback)sheet.warnings.unshift('豆包未返回可用结果，仅使用千问识别，未经双模型复核，请对照原图确认。');
  const used=await consumeDaily(env.DB,p.sub,dl,gl);
  return json({sheet,review,usage:{...used,device_limit:dl,global_limit:gl,expires_at:p.exp},provider:fallback?'qwen':'doubao'});
}
