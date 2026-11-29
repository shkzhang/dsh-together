# Agent Note: Quota HoverCard stacking

Status: implemented

English | [中文](2026-11-29-quota-hovercard-stacking.zh.md)

A quota card belongs above the picker that opened it. The official Desktop 0.2.2-rc.5 HoverCard portals a wrapper containing the fixed-position card and a pointer bridge. The older direct-to-body card has no wrapper. The plugin identifies both versions by its own quota-content marker and raises the card and its bridge together, without changing the layer of other HoverCards or using the host's generated class names.

Engine configuration uses the same quota graphics and details as the picker. It reads each registered adapter independently and asks the shared catalog to revalidate only when that adapter has not collected quota. The overview does not force a new query for an already sampled account, and one unavailable adapter does not hide another adapter’s data.

A source-only hover test cannot detect a card painted behind its anchor. When changing this rule, verify that the open card receives pointer hits above the picker and remains open when the pointer crosses onto it in the official component.
