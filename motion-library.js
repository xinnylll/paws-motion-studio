export const groups = {
  '日常活动': {
    Walk_F_IP:'走路', Run_F_IP:'跑步', Bark:'吠叫', Scratching:'抓痒',
    Digging_start:'准备刨地', Digging_loop:'刨地', Digging_end:'停止刨地',
  },
  '吃喝': {
    EatDrink_start:'低头准备吃喝', Eat_loop:'进食', Eat_tear:'撕咬食物', Drink_loop:'喝水', EatDrink_end:'吃喝后抬头',
  },
  '站立待机': {
    Idle_1:'待机 1',Idle_2:'待机 2',Idle_3:'待机 3',Idle_4:'待机 4',
    Idle_5_start:'待机 5 · 开始',Idle_5_loop:'待机 5',Idle_5_end:'待机 5 · 结束',Idle_6:'待机 6',Idle_7:'待机 7',
  },
  '坐姿与蹲伏': {
    Sitting_start:'坐下',Sitting_loop_1:'坐姿 1',Sitting_loop_2:'坐姿 2',Sitting_end:'坐姿起身',
    Crouch_Idle_start:'开始蹲伏',Crouch_Idle_loop_1:'蹲伏 1',Crouch_Idle_loop_2:'蹲伏 2',Crouch_Idle_end:'蹲伏起身',
  },
  '卧姿': {
    Lie_start:'卧下',Lie_loop_1:'卧姿 1',Lie_loop_2:'卧姿 2',Lie_end:'卧姿起身',
    Lie_belly_start:'趴下',Lie_belly_loop_1:'趴卧 1',Lie_belly_loop_2:'趴卧 2',Lie_belly_end:'趴卧起身',
  },
  '睡眠': {
    Lie_Sleep_start:'入睡',Lie_Sleep_loop:'睡觉',Lie_Sleep_end:'睡醒',
    Lie_belly_sleep_start:'趴卧入睡',Lie_belly_sleep:'趴睡',Lie_belly_sleep_end:'趴睡醒来',
  },
};

const names = new Map(Object.values(groups).flatMap(group => Object.entries(group)));
export function readableClip(name) {
  return names.get(name) || name.replaceAll('_',' ');
}

export function groupedClips(clips) {
  const result = [];
  const remaining = new Set(clips.map((_, i) => i));
  for (const [category,items] of Object.entries(groups)) {
    const ids = Object.keys(items).map(name => clips.findIndex(clip => clip.name === name)).filter(i => i >= 0);
    if (!ids.length) continue;
    result.push([category, ids]);
    ids.forEach(i => remaining.delete(i));
  }
  if (remaining.size) result.push(['其他动作',[...remaining]]);
  return result;
}

export function fillClips(select, clips) {
  select.replaceChildren();
  for (const [category,ids] of groupedClips(clips)) {
    const group = document.createElement('optgroup');
    group.label = category;
    for (const id of ids) {
      const option = new Option(readableClip(clips[id].name),id);
      option.title = clips[id].name;
      group.append(option);
    }
    select.append(group);
  }
  if (!clips.length) select.add(new Option('全部动作',''));
}
