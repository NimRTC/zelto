// ── 模块边界（ADR-182）：承接上一模块的尾随空行 ──

/**
 * 交付预览弹层 —— 显示**要打的 tag**（ADR-147 决策四 / D-63）。
 *
 * tag 是不可变锚点 —— 打错了改不回来。所以预览必须显示确切的 tag 名。
 */
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
async function openShipPreviewModal(versionLabel, planId, title, _btn, loc) {
  var where = loc || currentLocation;
  var body = el('div');
  body.appendChild(el('p', 'modal-lead', '正在算交付预览…'));

  openTodoDetail('交付预览', body, null);

  var payload = Object.assign({ version: versionLabel }, locBody(where));
  if (planId) payload.plan = planId;

  var res = await apiPost('/api/version/ship/preview', payload);
  if (!res.ok || !res.body?.ok) {
    const msg = (res.body && (res.body.error || res.body.reason)) || `HTTP ${res.status}`;
    clear(body);
    body.appendChild(el('p', 'notice bad', `预览失败：${msg}`));
    return;
  }

  clear(body);
  body.appendChild(
    el('p', 'modal-lead', '下面是**将要**发生的交付。这一步只读 —— 不会合入主干，也不会打 tag。'),
  );

  var facts = el('div', 'modal-facts');
  addFact(facts, '版本', res.body.version || versionLabel);
  addFact(facts, '版本分支', res.body.branch || '—');
  addFact(facts, '合入目标', res.body.targetBranch || '（主仓当前分支）');
  addFact(facts, '要打的 tag', res.body.tag || '（不打）');
  body.appendChild(facts);

  if (title) body.appendChild(el('p', 'muted small', `标题：${title}`));
  body.appendChild(
    el('p', 'modal-warn', 'tag 是**不可变**的 —— 打错了改不回来。请核对上面的 tag 名。'),
  );

  var foot = el('div', 'modal-btns');
  var cancel = el('button', 'btn', '取消');
  cancel.type = 'button';
  cancel.addEventListener('click', closeTodoDetail);
  var ok = el('button', 'btn ok', '⚡ 确认交付');
  ok.type = 'button';
  foot.appendChild(cancel);
  foot.appendChild(ok);

  ok.addEventListener('click', async () => {
    ok.disabled = true;
    ok.textContent = '交付中…（可能要一会儿）';
    var run = await apiPost('/api/version/ship', payload);
    if (run.ok && run.body?.ok) {
      closeTodoDetail();
      showBanner('notice ok', `✅ ${run.body.reason || '交付完成。'}`);
      if (run.body.tag) showBanner('notice', `tag：${run.body.tag}`);
      await render(currentView);
      return;
    }
    var msg = (run.body && (run.body.error || run.body.reason)) || `HTTP ${run.status}`;
    var errLine = el('p', 'modal-err');
    errLine.textContent = msg;
    body.appendChild(errLine);
    // ZD-079：超时之后的**取证结论**（三态 + 证据 + 下一步）。
    //
    // v9 实测：交付其实**成功**了（tag 打了、合并完成了），
    // 只是驾驶舱这边的等待被掐断。笼统的「超时」会让人不敢收尾 ——
    // 最坏是这一版白跑。所以要把「已经做完了」明确说出来。
    if (run.body?.diagnosis) {
      body.appendChild(renderOperationDiagnosis(run.body.diagnosis));
    }
    ok.disabled = false;
    ok.textContent = '⚡ 确认交付';
  });

  // 预览是异步补位的（先开详情、后拿数据）—— 底部按钮要在数据到了之后再挂上。
  // 就地详情没有遮罩层可找，直接挂进当前详情容器。
  if (activeDetail) {
    const oldFoot = activeDetail.querySelector('.modal-foot');
    if (oldFoot) oldFoot.parentNode.removeChild(oldFoot);
    const f = el('div', 'modal-foot');
    f.appendChild(foot);
    activeDetail.appendChild(f);
  }
}

/** 预览弹层里的一行事实。 */
function addFact(box, label, value) {
  var row = el('div', 'modal-fact');
  row.appendChild(el('span', 'modal-fact-k', label));
  row.appendChild(el('span', 'modal-fact-v', value));
  box.appendChild(row);
}

/**
 * 服务端没给 groups 时的兜底归并 —— **只归并，不重排**。
 *
 * 顺序仍按 `items` 的原序（那就是服务端的优先级排序）。
 * 为什么要有兜底：`/api/pending-actions` 的 `groups` 字段是**新增**的，
 * 老服务 / 拿不到时前端不能整个塌掉。
 */
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
function groupRestLocally(rest) {
  var out = [];
  var byKind = new Map();
  for (let i = 0; i < rest.length; i++) {
    const k = rest[i].kind;
    if (!byKind.has(k)) {
      byKind.set(k, []);
      out.push({ kind: k, label: pendingKindLabel(k), items: [] });
    }
    byKind.get(k).push(rest[i]);
  }
  for (let j = 0; j < out.length; j++) out[j].items = byKind.get(out[j].kind);
  return out;
}

/** 待办类别的中文标签 —— 与 CLI 的 `PENDING_KIND_LABEL` 同一份事实。 */
function pendingKindLabel(kind) {
  const map = {
    stalled: '停机',
    draft: '草稿',
    rerun: '退回',
    sign: '待签',
    requestSign: '待发签',
    merge: '待合',
    version: '版本',
    autoResolved: '自愈过',
    sliceState: '未开始',
    longRunning: '长跑',
  };
  return map[kind] || kind;
}

/**
 * 改动段 —— 文件级清单（与 CLI `zelto sign --review` 同一份事实）。
 *
 * **为什么给文件而不只给数字**：
 * 「改了 3 个文件 +120 -10」回答不了「这个改动该不该签」；
 * 「哪些文件被改了」才回答得了（ADR-072 §5.2）。
 *
 * **为什么不给全文 diff**：
 * 驾驶舱是**总览**，不是代码评审器 —— 全文 diff 会把这一页撑爆，
 * 反而让人看不见其它该看的。人要看全文去终端 `zelto diff <id>`。
 *
 * @param diff `facts.diff`；null = 拿不到（整节不显示，不编）
 */
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
function renderDiffSection(target, diff) {
  if (!diff || typeof diff.filesChanged !== 'number') return;

  target.appendChild(
    el(
      'h2',
      null,
      '改了什么（' +
        diff.filesChanged +
        ' 文件 · +' +
        diff.addedLines +
        ' -' +
        diff.deletedLines +
        '）',
    ),
  );

  if (diff.baseNote) {
    target.appendChild(el('p', 'muted small', `基准：${diff.baseNote}`));
  }

  const files = diff.files || [];
  if (files.length === 0) {
    target.appendChild(
      el(
        'p',
        'muted',
        diff.filesChanged === 0
          ? '没有查到文件级改动。'
          : `查到 ${diff.filesChanged} 个文件，但没有文件级明细。`,
      ),
    );
    return;
  }

  // ── 只渲染前 N 个文件 ──────────────────────────────────────────────
  //
  // 一次改动动到几百个文件是常事（重构、批量搬迁）。全渲染出来
  // 这一页就撑爆了 —— 而驾驶舱是**总览**，人在这儿要回答的是
  // 「这个改动该不该签」，不是逐行读 diff。
  //
  // 与 CLI `zelto sign --review` 同一套限额思路（ADR-070 §5.3）：
  // **给前 N 个 + 一行「还有 M 个」**。
  //
  // 但**不能只有上限没有出口**：真要看全部（比如要逐个核对某个
  // 大重构动了哪些文件）时，人不该被迫切回终端 ——
  // 驾驶舱是给人看东西的地方，不是给人「只许看一半」的地方。
  //
  // 所以给一个「展开全部」按钮：点了就地渲染剩余的，
  // 再点收起回到封顶视图。
  //
  // 注意「展开」是**纯前端**行为 —— 文件清单已经在 payload 里了
  // （`facts.diff.files`），不需要再请求一次服务端
  // （服务端那份已经是全部，只是渲染时截了）。
  const budget = DIFF_FILE_BUDGET;

  const list = el('div', 'diff-list');
  target.appendChild(list);

  /** 渲染一批文件行（追加到 list）。 */
  const renderRows = (items) => {
    for (const f of items) {
      const row = el('div', 'diff-file');
      row.appendChild(el('span', `diff-status ${f.status}`, diffStatusLabel(f.status)));
      row.appendChild(el('code', 'diff-path', f.path));
      const delta = el('span', 'diff-delta');
      if (f.added) delta.appendChild(el('span', 'add', `+${f.added}`));
      if (f.deleted) delta.appendChild(el('span', 'del', `-${f.deleted}`));
      row.appendChild(delta);
      list.appendChild(row);
    }
  };

  let expanded = false;
  renderRows(files.slice(0, budget));

  if (files.length > budget) {
    // 文本与按钮**分成两个节点**。
    //
    // 为什么不能写成「一个 <p>，点的时候 note.textContent = '...'」：
    // 在真 DOM 里赋 `textContent` 会**替换掉所有子节点** ——
    // 按钮自己也被抹掉了，于是点第一次能展开、再点就没得可点了。
    // （这是那种「浏览器里一用就露馅、但代码读起来完全合理」的坑。）
    //
    // 所以：文本在 span 里改，按钮独立存在。
    const note = el('p', 'muted small');
    const noteText = el('span');
    const toggle = el('button', 'btn link', '展开全部');
    const countText = `还有 ${files.length - budget} 个文件。`;

    toggle.addEventListener('click', () => {
      if (expanded) {
        // 收起 —— 把超出封顶的行删掉，回到首屏友好的样子。
        const rows = list.querySelectorAll('.diff-file');
        for (let i = budget; i < rows.length; i++) rows[i].remove();
        expanded = false;
        toggle.textContent = '展开全部';
        noteText.textContent = `${countText} 想看全部：`;
      } else {
        renderRows(files.slice(budget));
        expanded = true;
        toggle.textContent = '收起';
        noteText.textContent = `已展开全部 ${files.length} 个文件。`;
      }
    });

    noteText.textContent = `${countText} 想看全部：`;
    note.appendChild(noteText);
    note.appendChild(toggle);
    note.appendChild(document.createTextNode(` 或终端跑 zelto diff ${currentSliceId || '<id>'}`));
    target.appendChild(note);
  }
}

/** 改动类型 → 中文标签。 */
function diffStatusLabel(status) {
  const map = {
    added: '新增',
    modified: '修改',
    deleted: '删除',
    renamed: '改名',
    copied: '复制',
    untracked: '未跟踪',
    unknown: '未知',
  };
  return map[status] || status;
}

/**
 * 执行目录脉络（多工作区进展）—— 只在「切片」页出现的一节。
 *
 * 为什么要有它：ADR-112 只让人看见「仓库根 + 版本集成目录」这两种根；
 * 但同一个仓库在盘上常常还有**别的检出**——
 *
 *   - `.zelto/worktrees/<sliceId>/`：`zelto run` 建的切片执行目录规；
 *   - `git worktree list` 里那些**不是 zelto 建的**工作区
 *     （实测 nimrtc-v14：`D:/MyOpen/_wt_v14_code`、`D:/MyOpen/_wt_v14_docs`）。
 *
 * 看不见它们 = 人在那条工作区里做的事情，驾驶舱一个字也不会提。
 * 这一节只**摆事实**（种类 / 路径 / 分支 / HEAD / 它名下的切片），
 * 不判定「哪条好、哪条该收」。
 */
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
function renderWorktreeMap(target, map) {
  if (!map || !Array.isArray(map.entries) || map.entries.length === 0) return;
  const kindName = {
    root: '仓库根',
    version: '版本集成目录',
    slice: '切片执行目录',
    extra: '额外工作区',
  };
  // 折叠（2026-11-30）：这是「盘上有几份检出」的**逐条**明细。
  //
  // 2026-12-11：改为**默认收起**（原来是默认展开）。
  // 理由：条目会长（实测 11 条），默认展开时它把首屏挤下去一大截；
  // 而它回答的是「有哪几条战线」这类**按需**问题，不是「现在出没出事」。
  // 标题自带条数（「执行目录脉络（11）」），不展开也知道规模。
  const fold = collapsible(`执行目录脉络（${map.entries.length}）`, '点开看逐条战线');
  fold.foldBody.appendChild(
    el(
      'p',
      'muted small',
      '同一个仓库在盘上有几份检出 —— 仓库根、版本集成目录（version/<v>）、' +
        '切片执行目录（slice/<id>，zelto run 建的）、以及 git 记录的额外工作区。' +
        '切片状态只从 .zelto 根读；执行目录里的是基线快照，不当状态用。',
    ),
  );
  fold.foldBody.appendChild(
    table(
      ['种类', '路径', '分支 / HEAD', '本目录状态', '本片位置'],
      map.entries.map((e) => {
        const kindCell = el('span', 'badge', kindName[e.kind] || e.kind);
        const bh = el('span');
        if (e.branch) bh.appendChild(el('code', null, e.branch));
        else bh.appendChild(el('span', 'muted', e.head ? 'detached' : '未知'));
        if (e.head) bh.appendChild(el('span', 'muted small', ` @${String(e.head).slice(0, 8)}`));
        // 「这条战线的活是否已在主干里」—— 只是 git 祖先关系（HEAD ⊆ 主干），
        // 不是版本交付状态。全列出来的时候 v1/v2/v3 早就合进主干，
        // 不标的话人会把「5 条版本战线」读成「5 个版本在并行」。
        if (e.kind === 'version') {
          if (e.mergedIntoTrunk === 'merged') {
            bh.appendChild(el('span', 'badge', ' 已并入主干'));
          } else if (e.mergedIntoTrunk === 'diverged') {
            // 中性徽标，不是告警色：版本分支比主干跑得快是常态（v3 delivered 时
            // 可能还领先主干几十个提交）。红字会让人读成「和 delivered 矛盾」。
            // 真正该警惕的是「有未合并提交**且**版本状态说已交付」—— 那种由
            // 版本状态单元格自己去对照，这里只摆 git 事实。
            const d = el('span', 'badge', ' 主干之外');
            d.title =
              '这条版本分支/HEAD 有主干还没有的提交（git 祖先关系）' +
              (e.version ? `；版本状态是 ${e.version}` : '') +
              ' —— 只是 git 事实，不代表台账错了';
            bh.appendChild(d);
          }
        }
        const stateCell = el('span', 'muted small', e.hasZeltoState ? '有 .zelto 状态' : '无');
        const sliceCell = el('span');
        if (!e.slices || e.slices.length === 0) {
          sliceCell.textContent = '—';
        } else if (e.kind === 'slice') {
          const s = e.slices[0];
          sliceCell.appendChild(stateBadge(s.state, s));
          sliceCell.appendChild(el('span', null, ` ${s.id}`));
          // 执行目录自己的 .zelto 只是基线快照 —— 状态借自它真正所在的根
          sliceCell.appendChild(
            el('span', 'muted small', `（状态取自${rootName(s.scope, s.label)}）`),
          );
        } else {
          sliceCell.appendChild(
            el(
              'span',
              null,
              e.slices.length +
                ' 片 · ' +
                e.slices.filter((s) => s.state === 'completed').length +
                ' 完成',
            ),
          );
          // 状态分布：一眼看出这条战线卡在哪一段（frozen = 待跑，running = 在跑）
          const dist = {};
          e.slices.forEach((s) => {
            dist[s.state] = (dist[s.state] || 0) + 1;
          });
          const parts = Object.keys(dist).map((k) => `${k} ${dist[k]}`);
          if (parts.length > 0) {
            const line = el('div', 'muted small', parts.join(' · '));
            sliceCell.appendChild(line);
          }
        }
        const row = {
          cells: [kindCell, el('code', null, e.dir), bh, stateCell, sliceCell],
        };
        if (e.slices && e.slices.length > 0) {
          row.onClick = () => {
            const s = e.slices[0];
            showSliceDetail(s.id, false, { scope: s.scope, label: s.label });
          };
        }
        return row;
      }),
    ),
  );
  target.appendChild(fold);
}
