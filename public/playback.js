const $ = id => document.getElementById(id);

export function setBoundary(viewer, edge) {
  const t = viewer.action.time, end = viewer.sourceClip.duration;
  if (edge === 'clear') {
    viewer.inPoint = viewer.outPoint = null;
  } else if (edge === 'in' && t < end - 1e-5) {
    viewer.inPoint = t;
    if (viewer.outPoint != null && viewer.outPoint <= t + 1e-5) viewer.outPoint = null;
  } else if (edge === 'out' && t > 1e-5) {
    viewer.outPoint = t;
    if (viewer.inPoint != null && viewer.inPoint >= t - 1e-5) viewer.inPoint = null;
  }
}

export function rangeLabels(viewer) {
  const a = viewer?.inPoint, b = viewer?.outPoint;
  $('range-in').textContent = a != null ? '起 ' + a.toFixed(2) : '设起点';
  $('range-out').textContent = b != null ? '止 ' + b.toFixed(2) : '设终点';
  $('range-clear').hidden = a == null && b == null;
  $('range-note').textContent = a == null && b == null ? '' : '播放区间 ' + (a || 0).toFixed(2) + ' 到 ' + (b ?? viewer.sourceClip.duration).toFixed(2) + ' 秒';
  const len = viewer?.sourceClip?.duration || 1;
  const bar = $('timeline');
  for (const [edge,t] of [['left',a],['right',b]]) {
    const value = (t == null ? -2 : 100*t/len) + '%';
    bar.style.setProperty('--' + edge, value);
    bar.parentElement.style.setProperty('--' + edge, value);
    bar.parentElement.toggleAttribute(edge === 'left' ? 'data-in' : 'data-out',t != null);
  }
}

export function surfaceTools(viewer, job, jointLabel) {
  $('stage-options').hidden = !viewer?.root;
  $('angle').value = 'auto';
  $('material').hidden = !viewer?.inspection;
  $('material').value = 'texture';
  $('weight-bone').hidden = document.querySelector('.weight-scale').hidden = true;
  const bones = viewer?.inspection?.bones || [];
  const options = bones.map(bone => {
    const name = job?.joints?.find(k => k.replaceAll('.','') === bone || k === bone)
      || bone.replace(/([lrx])$/,'.$1');
    const option = new Option(jointLabel(name),bone);
    option.title = name;
    option.defaultSelected = name === 'c_thigh_b_dupli_001.l';
    return option;
  });
  $('weight-bone').replaceChildren(...options);
}

export function setupPlayback(viewer, updatePlayback) {
  const preview = document.querySelector('.preview');
  const icon = $('fullscreen');
  function toggleFull() {
    const expanded = preview.classList.toggle('expanded');
    document.body.classList.toggle('preview-expanded',expanded);
    for (const item of document.querySelectorAll('.topbar,.inspector')) item.inert = expanded;
    icon.setAttribute('aria-label', icon.title = expanded ? '退出全屏' : '全屏预览');
    icon.querySelector('use').setAttribute('href',expanded ? '#shrink' : '#expand');
    icon.focus({preventScroll:true});
  }
  icon.onclick = toggleFull;
  $('angle').onchange = () => viewer.viewFrom($('angle').value);
  const updateSurface = () => {
    const mode = $('material').value;
    $('weight-bone').hidden = document.querySelector('.weight-scale').hidden = mode !== 'weights';
    viewer.setSurface(mode,$('weight-bone').value);
  };
  $('material').onchange = $('weight-bone').onchange = updateSurface;
  $('speed').onchange = () => { viewer.speed = Number($('speed').value); };
  $('loop').onchange = () => { viewer.loop = $('loop').checked; };
  for (const edge of ['in','out','clear']) {
    $('range-'+edge).onclick = () => {
      if (!viewer.action) return;
      if (edge !== 'clear') viewer.playing = false;
      setBoundary(viewer,edge);
      rangeLabels(viewer);
      updatePlayback();
    };
  }
  $('play-toggle').onclick = () => {
    if (!viewer.action) return;
    if (!viewer.playing && viewer.action.time >= (viewer.outPoint ?? viewer.sourceClip.duration) - 1e-5) {
      viewer.setTime(viewer.inPoint ?? 0);
    }
    viewer.playing = !viewer.playing;
    updatePlayback();
  };
  $('timeline').addEventListener('keydown',e => {
    if (!viewer.action || e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.code === 'Space') {
      e.preventDefault();
      if (!e.repeat) $('play-toggle').click();
      return;
    }
    if (!['ArrowLeft','ArrowRight'].includes(e.key)) return;
    e.preventDefault();
    viewer.stepFrame(e.key === 'ArrowLeft' ? -1 : 1);
    updatePlayback();
  });
  document.addEventListener('keydown',e => {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || document.querySelector('dialog[open]')) return;
    if (e.key === 'Escape' && preview.classList.contains('expanded')) {
      toggleFull();
      return;
    }
    if (!viewer.action || e.target.closest('input,textarea,select,summary,[contenteditable],[role="slider"]')) return;
    if (e.code === 'Space' && !e.repeat) {
      if (e.target.matches('button:focus-visible') && e.target !== $('play-toggle')) return;
      e.preventDefault();
      $('play-toggle').click();
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      viewer.stepFrame(e.key === 'ArrowLeft' ? -1 : 1);
      updatePlayback();
    }
  });
}
