const $ = id => document.getElementById(id);
const number = value => value.toLocaleString('zh-CN');
const labels = {
  chest:'肩胸挤压', collapsed:'全身挤压', stretched:'过度拉伸', chestCrossings:'肩胸疑似相交', crossings:'全身疑似相交',
};
const pairs = metric => metric === 'crossings' || metric === 'chestCrossings';
const chest = metric => metric === 'chest' || metric === 'chestCrossings';

export function reportTitle({accepted,before,after}) {
  if (!accepted) return '已保留优化前版本';
  const part = before.chest ? 'chest' : 'collapsed';
  if (before[part] > 0 && after[part] === 0) return '未检出' + (part === 'chest' ? '肩胸' : '全身') + '严重挤压';
  const gain = 100 * (1 - after[part] / Math.max(1,before[part]));
  if (before[part] && gain >= 99.95) return labels[part] + '剩余 ' + number(after[part]) + ' 面次';
  return before[part] && gain > .05 ? labels[part] + '减少 ' + gain.toFixed(1) + '%' : '已通过动作复测';
}

export function rankedFrames(audit, source, metric) {
  return audit[source].clips.map(clip => ({ name:clip.name, ...clip.worst[metric] }))
    .sort((a,b) => b.value - a.value);
}

export function showReport(job, detail) {
  const audit = job?.resultUrl && !job.reviewedUrl && job.audit;
  $('skin-report').hidden = !audit;
  if (!audit) return;
  const {before,after,accepted} = audit;
  $('skin-headline').textContent = reportTitle(audit);
  $('after-title').textContent = accepted ? '优化后' : '未采用';
  $('skin-totals').replaceChildren(...Object.entries(labels).filter(([key]) => !chest(key) || before.chestFaces)
    .map(([key,title]) => {
      const row = document.createElement('tr');
      const label = document.createElement('th');
      label.scope = 'row';
      label.textContent = title;
      row.append(label);
      row.insertCell().textContent = number(before[key]);
      const end = row.insertCell();
      end.textContent = number(after[key]);
      end.className = after[key] > before[key] ? 'error' : 'better';
      return row;
    }));
  $('skin-scope').textContent = '实际 GLB · 每秒 ' + before.fps + ' 帧，含首尾。全身 ' + number(before.faces)
    + ' 面，按骨架划定肩胸 ' + number(before.chestFaces) + ' 面。相交检测覆盖 ' + number(before.contactFrames) + ' 帧。';
  $('skin-detail').textContent = detail;
}

export class SkinPanel {
  constructor(viewer, setClip, updatePlayback, readableClip, status) {
    Object.assign(this,{viewer, setClip, updatePlayback, readableClip, status});
    $('compare-mode').onclick = e => {
      const mode = e.target.closest('button')?.dataset.compare;
      if (mode) void this.compare(mode);
    };
    const bar = $('splitter');
    const move = x => {
      viewer.divider = Math.max(.05, Math.min(.95,x));
      viewer.repaint = true;
      const percent = Math.round(viewer.divider * 100);
      bar.setAttribute('aria-valuenow',percent);
      $('compare-labels').style.setProperty('--split',viewer.divider*100+'%');
    };
    bar.onpointerdown = e => { e.preventDefault(); bar.setPointerCapture(e.pointerId); };
    bar.onpointermove = e => {
      if (!bar.hasPointerCapture(e.pointerId)) return;
      const rect = $('compare-labels').getBoundingClientRect();
      move((e.clientX - rect.left) / rect.width);
    };
    bar.onkeydown = e => {
      if (!['ArrowLeft','ArrowRight','Home','End'].includes(e.key)) return;
      e.preventDefault();
      e.stopPropagation();
      move(e.key === 'Home' ? 0 : e.key === 'End' ? 1 : viewer.divider+(e.key === 'ArrowLeft' ? -.02 : .02));
    };
    $('inspect-source').onchange = () => this.rank();
    $('inspect-metric').onchange = () => this.rank();
    $('show-heat').onchange = () => this.heat(true);
    $('focus-problem').onclick = () => viewer.focusProblem();
    $('worst-frame').onclick = () => this.locate(this.rows[$('inspect-clip').value] || this.rows[0]);
    viewer.onInspect = (before,after) => {
      const key = viewer.filter;
      const unit = pairs(key) ? ' 对' : ' 面';
      const count = data => number(data[key]) + unit;
      $('frame-metrics').textContent = '当前帧　' + (before ? count(before) + ' → ' : '') + count(after);
      $('frame-metrics').title = $('heat-caption').textContent;
      $('frame-metrics').hidden = false;
      $('focus-problem').hidden = !(before?.[key] || after[key]);
    };
  }

  set(job) {
    const {viewer} = this;
    this.job = job;
    this.rows = null;
    this.audit = job?.resultUrl && !job.reviewedUrl && viewer.inspection && viewer.clips.length && job.audit;
    this.epoch = (this.epoch || 0) + 1;
    this.loading = false;
    this.failed = false;
    $('inspect-source').value = 'before';
    $('inspect-source').hidden = !this.audit?.accepted;
    $('inspect-metric').options[0].disabled = !this.audit?.before.chestFaces;
    this.hasChestPeak = Boolean(this.audit && ['before','after'].every(source =>
      this.audit[source].clips.every(c => c.worst.chestCrossings)));
    $('inspect-metric').querySelector('[value="chestCrossings"]').disabled = !this.hasChestPeak || !this.audit?.before.chestFaces;
    $('inspect-metric').value = this.audit?.before.chestFaces ? 'chest' : 'collapsed';
    $('show-heat').checked = false;
    this.status($('compare-message'));
    this.sync();
  }

  sync() {
    const {viewer,audit,job} = this;
    const comparison = Boolean(audit && job.referenceUrl);
    $('comparison').hidden = !comparison;
    const mode = viewer.mode;
    $('compare-labels').hidden = mode === 'single';
    $('splitter').hidden = mode !== 'wipe';
    $('compare-labels').classList.toggle('side-by-side',mode === 'side');
    $('corrective-toggle').disabled = this.loading || mode !== 'single';
    for (const button of $('compare-mode').children) {
      button.disabled = this.loading || !viewer.correctives;
      button.setAttribute('aria-pressed',String(button.dataset.compare === mode));
    }
    if (comparison && !viewer.correctives) this.status($('compare-message'),'仅看基础蒙皮。开启形态键可对比。');
    else if (!this.loading && !this.failed) this.status($('compare-message'));
  }

  async compare(mode) {
    if (this.loading || !this.job?.referenceUrl || !this.viewer.correctives) return;
    const epoch = this.epoch;
    this.failed = false;
    this.loading = true;
    this.sync();
    if (mode !== 'single' && !this.viewer.other) this.status($('compare-message'),'正在载入优化前的动作…');
    try {
      await this.viewer.compare(this.job.referenceUrl,mode);
    } catch (error) {
      if (epoch === this.epoch) {
        this.failed = true;
        this.status($('compare-message'),error.message.includes('时长') ? error.message : '对比模型加载失败，请重试。',true);
      }
    } finally {
      if (epoch === this.epoch) {
        this.loading = false;
        this.sync();
      }
    }
  }

  bind() {
    this.sync();
    const active = Boolean(this.audit && this.viewer.correctives);
    // The audit describes the exported GLB with all its corrective tracks.
    if (this.audit) $('skin-report').hidden = !active;
    $('inspect-filters').hidden = $('frame-tools').hidden = !active;
    $('inspect-help').hidden = active;
    $('inspect-help').textContent = '选择动作，定位变形最大的一帧。';
    if (!active) {
      this.rows = null;
      $('risk-list').hidden = true;
      this.status($('inspect-info'));
      this.viewer.filter = null;
      $('show-heat').checked = false;
      return false;
    }
    $('motion-check').hidden = false;
    const risks = this.audit.accepted ? this.audit.inspect : [];
    const list = $('risk-list');
    list.hidden = !risks?.length;
    if (risks?.length) {
      list.firstElementChild.textContent = risks.length + ' 个动作有局部指标上升';
      list.lastElementChild.replaceChildren(...risks.map(name => {
        const after = this.audit.after.clips.find(c => c.name === name);
        const before = this.audit.before.clips.find(c => c.name === name);
        const metric = ['chest','collapsed','stretched','crossings','chestCrossings'].find(k => after[k] > before[k]);
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = this.readableClip(name) + ' · ' + (labels[metric] || '肩胸相交') + ' +' + number(after[metric]-before[metric]);
        button.onclick = () => {
          $('inspect-source').value = 'after';
          const fallback = metric === 'chestCrossings' && !this.hasChestPeak;
          $('inspect-metric').value = fallback ? 'crossings' : metric;
          this.rank();
          this.locate(this.rows.find(row => row.name === name));
          this.status($('inspect-info'), '整段' + labels[metric] + ' ' + number(before[metric]) + ' → ' + number(after[metric])
            + (pairs(metric) ? ' 对次。' : ' 面次。') + (fallback ? '旧报告仅可定位全身相交峰值。' : '已定位到优化后的峰值帧。'));
        };
        return button;
      }));
    }
    this.rank();
    return true;
  }

  rank() {
    this.status($('inspect-info'));
    const metric = $('inspect-metric').value;
    const source = $('inspect-source').value;
    const rows = this.rows = rankedFrames(this.audit,source,metric);
    const select = $('inspect-clip');
    select.replaceChildren(...rows.map((row,i) => {
      const option = new Option(this.readableClip(row.name),String(i));
      option.dataset.ranked = option.text + '　' + number(row.value) + (pairs(metric) ? ' 对' : ' 面');
      return option;
    }));
    select.onchange = () => this.locate(rows[select.value]);
    this.syncChoice(this.viewer.sourceClip?.name);
    this.heat(false);
  }

  syncChoice(name) {
    if (!this.audit || !this.rows?.length || !this.viewer.correctives) return false;
    const index = this.rows.findIndex(row => row.name === name);
    if (index < 0) {
      $('inspect-clip').selectedIndex = -1;
      $('peak-value').hidden = true;
      $('worst-frame').disabled = true;
      $('worst-frame').textContent = '无检测数据';
      return false;
    }
    const row = this.rows[index], metric = $('inspect-metric').value;
    const select = $('inspect-clip');
    select.value = String(index);
    // The selected peak has its own readout. Keep the other counts visible
    // in the list so a user can choose the next motion by severity.
    for (const option of select.options) {
      option.text = option.selected ? this.readableClip(row.name) : option.dataset.ranked;
    }
    const value = $('peak-value');
    value.hidden = false;
    value.textContent = '峰值 ' + number(row.value) + (pairs(metric) ? ' 对' : ' 面');
    value.title = this.readableClip(row.name) + '，第 ' + (row.frame + 1) + ' 帧';
    $('worst-frame').textContent = row.value ? '定位峰值帧' : '未检出';
    $('worst-frame').title = value.title;
    $('worst-frame').disabled = !row.value;
    return true;
  }

  locate(row) {
    if (!row) return;
    const {viewer} = this;
    const id = viewer.clips.findIndex(clip => clip.name === row.name);
    if (id < 0) return this.status($('inspect-info'),'没有找到对应动作。',true);
    this.setClip(id);
    viewer.setTime(row.frame / this.audit.before.fps);
    $('inspect-clip').value = String(this.rows.indexOf(row));
    $('show-heat').checked = true;
    this.heat(true);
    if (viewer.mode === 'single' && this.job.referenceUrl) void this.compare('side');
  }

  heat(pause) {
    const {viewer} = this;
    viewer.filter = $('show-heat').checked ? $('inspect-metric').value : null;
    if (pause && viewer.filter) {
      viewer.playing = false;
      this.updatePlayback();
    }
    viewer.dirty = true;
    $('frame-metrics').hidden = true;
    this.caption();
  }

  caption() {
    const {filter,playing} = this.viewer;
    const caption = $('heat-caption');
    caption.hidden = !filter;
    if (!filter || playing) $('frame-metrics').hidden = $('focus-problem').hidden = true;
    if (filter) {
      caption.dataset.metric = filter;
      caption.textContent = playing ? '暂停后恢复标记' : pairs(filter) ? '紫色标记疑似相交，接触也可能计入。'
        : filter === 'stretched' ? '黄色标记过度拉伸。' : '红点标出' + labels[filter] + '，含被遮挡的面。';
    }
  }
}

