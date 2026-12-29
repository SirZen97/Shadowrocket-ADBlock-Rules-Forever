// Variables used by Scriptable.
// icon-color: blue; icon-glyph: plane;
// 「地区订阅」在 Scriptable App 内运行。可给 Shadowrocket 文件夹添加同名文件书签。
// 不发起网络请求。只读订阅模型，仅将订阅备注写入地区组和低倍率组。

const defaultGroups = ["香港节点", "台湾节点", "日本节点", "新加坡节点", "韩国节点", "美国节点", "低倍率节点"];

function check(ok, reason) {
  if (!ok) throw new Error(reason);
}

// Read only the plist references needed for the type and subscription title.
// NSKeyedArchiver UIDs index $objects, whereas plist references index the offset table.
function subscriptionTitles(bytes) {
  const invalid = "无法识别订阅文件，请先在小火箭中同步最新的 iCloud 数据。";
  const trailer = bytes.length - 32;
  check(trailer > 8 && String.fromCharCode(...bytes.slice(0, 8)) === "bplist00", invalid);
  function uint(at, size) {
    check(at >= 0 && size > 0 && size <= 8 && at + size <= bytes.length, invalid);
    let n = 0;
    for (let i = 0; i < size; i++) n = n * 256 + bytes[at + i];
    check(Number.isSafeInteger(n), invalid);
    return n;
  }
  const offsetSize = bytes[trailer + 6], refSize = bytes[trailer + 7];
  const count = uint(trailer + 8, 8), root = uint(trailer + 16, 8);
  const offsets = uint(trailer + 24, 8);
  check(offsetSize && refSize && offsets + count * offsetSize <= trailer, invalid);

  function record(id) {
    check(id >= 0 && id < count, invalid);
    const start = uint(offsets + id * offsetSize, offsetSize);
    check(start >= 8 && start < offsets, invalid);
    const type = bytes[start] >> 4;
    let size = bytes[start] & 15, data = start + 1;
    if (type === 8) size++;
    else if (size === 15 && [5, 6, 7, 10, 13].includes(type)) {
      const marker = bytes[data++];
      check((marker >> 4) === 1, invalid);
      const width = 2 ** (marker & 15);
      size = uint(data, width);
      data += width;
    }
    return { type, size, data };
  }
  function refs(id, kind = 10) {
    const { type, size, data } = record(id);
    const length = kind === 13 ? size * 2 : size;
    check(type === kind && data + length * refSize <= offsets, invalid);
    return Array.from({length}, (_, i) => uint(data + i * refSize, refSize));
  }
  function string(id) {
    if (id == null) return "";
    const { type, size, data } = record(id);
    if (![5, 6, 7].includes(type) || size > 512) return "";
    const width = type === 6 ? 2 : 1;
    check(data + size * width <= offsets, invalid);
    let value = "";
    for (let i = 0; i < size; i++) value += String.fromCharCode(uint(data + i * width, width));
    if (type !== 7) return value;
    const encoded = Array.from(bytes.slice(data, data + size), b => "%" + b.toString(16).padStart(2, "0"));
    return decodeURIComponent(encoded.join(""));
  }
  function dict(id) {
    const all = refs(id, 13), half = all.length / 2;
    const fields = new Map();
    for (let i = 0; i < half; i++) fields.set(string(all[i]), all[half + i]);
    return fields;
  }
  const pool = refs(dict(root).get("$objects"));
  function resolve(id) {
    if (id == null) return undefined;
    const item = record(id);
    if (item.type !== 8) return id;
    const index = uint(item.data, item.size);
    check(index < pool.length, invalid);
    return index === 0 ? undefined : pool[index];
  }

  const names = [];
  for (const id of pool) {
    if (record(id).type !== 13) continue;
    const fields = dict(id);
    if (fields.has("NS.keys") && fields.has("NS.objects")) {
      const keys = refs(fields.get("NS.keys")), values = refs(fields.get("NS.objects"));
      check(keys.length === values.length, invalid);
      keys.forEach((key, i) => {
        const name = string(resolve(key));
        if (name === "type" || name === "title") fields.set(name, values[i]);
      });
    }
    if (string(resolve(fields.get("type"))).toLowerCase() === "subscribe")
      names.push(string(resolve(fields.get("title"))));
  }
  return names;
}

// Require a unique, nonempty subscription label that occupies exactly one policy field.
function safeName(s) {
  return typeof s === "string" && s.length && s === s.trim() && !/[,=;#\x00-\x1f\u2028\u2029]|:\/\//.test(s)
    && !/^(?:DIRECT|PROXY|REJECT(?:-.*)?)$/i.test(s);
}

function parseProfile(text) {
  const lines = text.split(/(\r?\n)/);
  const marker = text.match(/^#[ \t]*地区订阅组[ \t]*=([^\r\n]+)$/m);
  const targets = marker ? marker[1].split(",").map(x => x.trim()) : defaultGroups;
  // Older copies of the template only listed the six regions.
  if (targets.length === 6 && defaultGroups.slice(0, 6).every(s => targets.includes(s))) targets.push("低倍率节点");
  check(targets.length === defaultGroups.length && defaultGroups.every(s => targets.includes(s)),
    "地区订阅组清单有误，请检查配置开头的注释。");
  const groups = [];
  let inGroups = false;
  lines.forEach((line, index) => {
    const header = line.trim().match(/^\[([^\]]+)\]$/);
    if (header) inGroups = header[1].trim().toLowerCase() === "proxy group";
    if (!inGroups) return;
    const match = line.match(/^([ \t]*([^#;=\s][^=]*?)[ \t]*=[ \t]*url-test[ \t]*,)(.*)$/i);
    if (!match || !targets.includes(match[2])) return;
    const [, prefix, name, tail] = match;
    // Split at option boundaries so commas in a regex such as {1,3} stay intact.
    const settings = tail.split(/,(?=\s*[a-z][\w-]*\s*=)/i);
    const names = /^\s*[a-z][\w-]*\s*=/i.test(settings[0]) ? []
      : settings.shift().split(",").map(s => s.trim());
    const using = settings.some(s => /^\s*use\s*=\s*(?:true|1)\s*$/i.test(s));
    check(!groups.some(g => g.name === name) && settings.some(s => /^\s*policy-regex-filter\s*=\s*\S/i.test(s))
      && (!names.length || (using && names.every(safeName))), name + " 有重复、手工策略或缺少正则，请检查后重试。");
    const options = settings.filter(s => !/^\s*use\s*=/i.test(s));
    groups.push({ name, index, prefix, names, options });
  });
  check(groups.length === targets.length, "未找到完整的地区组和低倍率组，请确认选中了本仓库的 lazy_group.conf。");
  function bind(provider) {
    check(safeName(provider), "请选择一个有唯一备注的订阅。");
    const copy = lines.slice();
    for (const g of groups) copy[g.index] = g.prefix + provider + ",use=true," + g.options.join(",");
    return copy.join("");
  }
  return { groups, bind };
}

function choices(titles) {
  const counts = new Map();
  for (const name of titles) {
    const key = name.toUpperCase();
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return titles.filter(name => safeName(name) && counts.get(name.toUpperCase()) === 1);
}

async function message(title, text) {
  const a = new Alert();
  a.title = title;
  a.message = text;
  a.addAction("好");
  await a.presentAlert();
}

async function runPicker() {
  const fm = FileManager.local();
  const folder = fm.bookmarkExists("Shadowrocket")
    ? fm.bookmarkedPath("Shadowrocket") : await DocumentPicker.openFolder();
  if (!folder) return;
  const model = fm.joinPath(folder, "shadowrocket.v2.model");
  check(fm.fileExists(model), "请先在小火箭「数据 → iCloud」同步订阅，再选择 iCloud 云盘中的 Shadowrocket 文件夹。");
  const dirs = [folder];
  for (const entry of fm.listContents(folder)) {
    const dir = fm.joinPath(folder, entry);
    if (/^(?:config(?:uration)?s?|配置)$/i.test(entry) && fm.isDirectory(dir)) dirs.push(dir);
  }
  const matches = [];
  for (const dir of dirs) {
    for (const name of fm.listContents(dir)) {
      if (/^lazy_?group\.conf$/i.test(name)) matches.push(fm.joinPath(dir, name));
    }
  }
  check(matches.length === 1, "请在小火箭的 iCloud 文件夹中保留一份名为 lazy_group.conf 的配置。");
  const path = matches[0];
  await fm.downloadFileFromiCloud(model);
  await fm.downloadFileFromiCloud(path);
  const titles = subscriptionTitles(fm.read(model).getBytes());
  const providers = choices(titles);
  check(providers.length, "没有找到可用的订阅。请给订阅设置不同的简短备注，并重新同步 iCloud。");
  const source = fm.readString(path);
  const profile = parseProfile(source);
  const current = profile.groups[0].names[0];
  const same = profile.groups.every(g => g.names.length === 1 && g.names[0] === current);
  const allOpen = profile.groups.every(g => !g.names.length);
  const status = same ? "当前使用 " + current : allOpen ? "当前未限定订阅" : "当前各组设置不同";
  const sheet = new Alert();
  sheet.title = "地区订阅";
  sheet.message = status + "。选一家，同时修改六个地区组和低倍率组。"
    + (titles.length === providers.length ? "" : "\n已略过空白、重名或格式不兼容的备注。");
  for (const name of providers) sheet.addAction(same && name === current ? "✓ " + name : name);
  sheet.addCancelAction("取消");
  const selected = await sheet.presentSheet();
  if (selected < 0) return;
  const provider = providers[selected];
  const result = profile.bind(provider);
  if (result === source) return;

  // Never replace an edit that arrived via iCloud while the sheet was open.
  const backup = path + ".region-picker.bak";
  if (fm.fileExists(backup)) await fm.downloadFileFromiCloud(backup);
  check(fm.readString(path) === source, "选择期间配置有更新，请重新运行。");
  fm.writeString(backup, source);
  check(fm.readString(backup) === source, "备份校验失败，已停止写入。");
  fm.writeString(path, result);
  check(fm.readString(path) === result, "写入校验失败。原配置在同目录的 .bak 文件中。");
  await message("已统一为 " + provider, "回到小火箭，点该文件的「使用配置」加载更改。");
}

try {
  await runPicker();
} catch (error) {
  await message("未完成切换", error.message || "请检查文件访问权限和 iCloud 同步状态。");
}
Script.complete();
