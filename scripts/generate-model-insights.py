#!/usr/bin/env python3
"""Build the public model-info snapshot; the plugin never runs this script."""
import argparse
import csv
import io
import json
import math
import re
import unicodedata
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

MODELS = "https://models.dev/api.json"
ARENA = "https://datasets-server.huggingface.co/rows"
EPOCH = "https://epoch.ai/data/eci_scores.csv"
# Brand-specific catalogs may report publisher pricing. Aggregators never do.
OWNERS = {
    "anthropic": ("Anthropic", "Anthropic"),
    "openai": ("OpenAI", "OpenAI"),
    "google": ("Google", "谷歌"),
    "deepseek": ("DeepSeek", "深度求索"),
    "zai": ("Z.ai", "智谱"),
    "moonshotai": ("Moonshot AI", "月之暗面"),
    "minimax": ("MiniMax", "MiniMax"),
    "xai": ("xAI", "xAI"),
    "mistral": ("Mistral AI", "Mistral AI"),
    "cohere": ("Cohere", "Cohere"),
    "xiaomi": ("Xiaomi", "小米"),
    "stepfun": ("StepFun", "阶跃星辰"),
    "alibaba": ("Alibaba", "阿里巴巴"),
}
NAMESPACES = {
    **{key: key for key in OWNERS},
    "zhipuai": "zai", "z-ai": "zai", "mistralai": "mistral", "qwen": "alibaba",
    "stepfun-ai": "stepfun",
}
# A long-listed priced model whose absence signals a truncated upstream catalog.
PRICED_SENTINEL = "anthropic/claude-sonnet-4-6"
DATE_SUFFIX = re.compile(r"-(?:20\d{2}-?\d{2}-?\d{2}|20\d{2}\d{2}\d{2}|\d{4})$")
EFFORTS = {"low", "medium", "high", "xhigh", "max", "ultra"}
DESCRIPTIONS_ZH = Path(__file__).with_name("model-insight-descriptions.zh.json")
ARENA_METRICS = {
    "text_style_control": ("arena-text", "rating"),
    "webdev": ("arena-web", "rating"),
    "agent_capability": ("arena-agent", "index_score"),
}


def key(value):
    return re.sub(r"[\s_]+", "-", unicodedata.normalize("NFKC", value).strip().lower())


def download(url, max_bytes):
    request = urllib.request.Request(url, headers={"User-Agent": "DSH-Together-Model-Catalog/1.0"})
    with urllib.request.urlopen(request, timeout=35) as response:
        raw = response.read(max_bytes + 1)
    if len(raw) > max_bytes:
        raise ValueError(f"Source above byte limit: {url}")
    return raw.decode("utf-8")


def numeric(value):
    return type(value) in (int, float) and math.isfinite(value) and value >= 0


def model_rows(source, translations):
    records = {}
    aliases = {}
    native_priced_ids = set()
    native_raw_prices = {}

    def add(owner, model, native):
        raw_id = model["id"]
        canonical = model.get("canonical_model_id") or f"{owner}/{raw_id}"
        if "/" not in canonical or NAMESPACES.get(canonical.split("/")[0]) != owner:
            return
        label = model.get("name", raw_id)
        if not native and key(raw_id.split("/", 1)[-1]) != key(canonical.split("/", 1)[-1]):
            return  # aggregator routing aliases are not independent releases
        cost = model.get("cost") or {}
        native_price = (
            {k: cost[k] for k in ("input", "output")}
            if native and numeric(cost.get("input")) and numeric(cost.get("output"))
            else None
        )
        if native_price is not None:
            native_raw_prices.setdefault(f"{owner}/{raw_id}", native_price)
        for alias in (raw_id, canonical, canonical.split("/", 1)[-1], label):
            aliases.setdefault(key(alias), set()).add(canonical)
        if canonical in records:
            return
        modalities = model.get("modalities") or {}
        media = [item for item in ("image", "audio", "video") if item in modalities.get("input", [])]
        tags = [tag for tag, enabled in {
            "reasoning": model.get("reasoning"), "tools": model.get("tool_call"),
            "vision": "image" in media, "audio": "audio" in media, "video": "video" in media,
            "openWeights": model.get("open_weights"),
        }.items() if enabled is True]
        en, zh = OWNERS[owner]
        record = {"id": canonical, "name": label, "publisher": {"en": en, "zh": zh},
                  "tags": tags, "scores": []}
        raw = model.get("description")
        description = " ".join(raw.split()) if isinstance(raw, str) else ""
        if 0 < len(description) <= 200:
            translated = translations.get(description)
            record["description"] = {"en": description, **({"zh": translated} if translated else {})}
            record["summary"] = {"en": description, "zh": translated or description}
        else:
            # Older v1 clients require this field; new clients show no invented description.
            record["summary"] = {"en": "No catalog description", "zh": "目录暂无简介"}
        for field in ("context", "output"):
            value = (model.get("limit") or {}).get(field)
            if type(value) is int and value > 0:
                record[field] = value
        if native_price is not None:
            record["price"] = native_price
            native_priced_ids.add(canonical)

        records[canonical] = record

    for owner in OWNERS:
        for model in source.get(owner, {}).get("models", {}).values():
            add(owner, model, True)
    for rid, model in source.get("openrouter", {}).get("models", {}).items():
        owner = NAMESPACES.get(rid.split("/", 1)[0])
        if owner:
            add(owner, model, False)
    # Publishers sometimes list only a dated snapshot (e.g. `deepseek/deepseek-v4.1-flash-1017`)
    # or map an undated API id onto it, while aggregators expose the undated canonical id
    # (`deepseek/deepseek-v4.1-flash`). Inherit the authoritative publisher price only when
    # the publisher catalog identifies a single unambiguous price for that model.
    dated_native_prices = {}
    for mid in native_priced_ids:
        match = DATE_SUFFIX.search(mid)
        if match:
            base = mid[:match.start()]
            dated_native_prices.setdefault(base, []).append(records[mid]["price"])
    for mid, record in records.items():
        if "price" in record:
            continue
        if mid in native_raw_prices:
            record["price"] = dict(native_raw_prices[mid])
            continue
        candidates = dated_native_prices.get(mid)
        if candidates and all(price == candidates[0] for price in candidates):
            record["price"] = dict(candidates[0])
    unique = {alias: next(iter(ids)) for alias, ids in aliases.items() if len(ids) == 1}
    for alias, rid in sorted(unique.items()):
        records[rid].setdefault("aliases", []).append(alias)
    for record in records.values():
        record.setdefault("aliases", [])
    return records, unique


def join_scores(records, aliases, arena, epoch):
    for config, payload in arena.items():
        metric, field = ARENA_METRICS[config]
        overall = [item["row"] for item in payload["rows"] if item["row"]["category"] == "overall"]
        if not overall:
            raise ValueError(f"No overall rows for {metric}")
        latest = max(row["leaderboard_publish_date"] for row in overall)
        found = set()
        for row in overall:
            if row["leaderboard_publish_date"] != latest or not numeric(row.get(field)):
                continue
            name = row["model_name"]
            match = re.fullmatch(r"(.+?) \(([^()]+)\)", name)
            effort = match[2].lower() if match else None
            if effort is not None and effort not in EFFORTS:
                continue  # harness/mode-qualified evaluations are not equivalent
            mid = aliases.get(key(match[1] if match else name))
            if mid is None or (mid, effort) in found:
                continue
            found.add((mid, effort))
            score = {"metric": metric, "value": round(row[field], 2), "date": latest}
            if effort is not None:
                score["effort"] = effort
            records[mid]["scores"].append(score)
        if not found:
            raise ValueError(f"No exact model matches for {metric}")
    matched = set()
    for row in csv.DictReader(io.StringIO(epoch)):
        mid = aliases.get(key(row["Display name"]))
        if mid is None or mid in matched:
            continue
        score = float(row["eci"])
        if numeric(score):
            records[mid]["scores"].append({"metric": "epoch-eci", "value": round(score, 2),
                                            "date": row["date"]})
            matched.add(mid)
    if not matched:
        raise ValueError("No exact model matches for Epoch ECI")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("output", type=Path)
    parser.add_argument("--input-dir", type=Path, help="Replay previously downloaded source samples")
    inputs = parser.parse_args()

    def source(file, url, size):
        return (inputs.input_dir / file).read_text() if inputs.input_dir else download(url, size)

    models = json.loads(source("models.json", MODELS, 16 * 1024 * 1024))
    arena = {}
    for config in ARENA_METRICS:
        query = urllib.parse.urlencode({
            "dataset": "lmarena-ai/leaderboard-dataset", "config": config,
            "split": "latest", "offset": 0, "length": 100,
        })
        arena[config] = json.loads(source(f"{config}.json", f"{ARENA}?{query}", 1024 * 1024))
    epoch = source("epoch.csv", EPOCH, 1024 * 1024)
    translations = json.loads(DESCRIPTIONS_ZH.read_text(encoding="utf-8"))
    if not isinstance(translations, dict) or any(
        not isinstance(value, str) or not 0 < len(value) <= 200 for value in translations.values()
    ):
        raise ValueError("Invalid Chinese model descriptions")
    records, aliases = model_rows(models, translations)
    join_scores(records, aliases, arena, epoch)
    if len(records) < 100 or PRICED_SENTINEL not in records or "price" not in records[PRICED_SENTINEL]:
        raise ValueError("Catalog unexpectedly small or missing sentinel pricing")
    if not any("description" in record for record in records.values()):
        raise ValueError("Catalog has no usable model descriptions")
    output = {"version": 1, "generatedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
              "models": [records[mid] for mid in sorted(records)]}
    serialized = json.dumps(output, ensure_ascii=False, separators=(",", ":"), allow_nan=False) + "\n"
    if len(serialized.encode()) > 2 * 1024 * 1024:
        raise ValueError("Snapshot exceeds the plugin's byte limit")
    inputs.output.write_text(serialized, encoding="utf-8")
    print(f"{len(records)} models; {sum(bool(r['scores']) for r in records.values())} scored")


if __name__ == "__main__":
    main()
