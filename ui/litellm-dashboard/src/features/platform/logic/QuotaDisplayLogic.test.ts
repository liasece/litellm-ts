import { describe, expect, it } from "vitest";
import {
	formatResetCountdown,
	formatShortResetCountdown,
	isRemainingExhausted,
	QUOTA_TONE_COLORS,
	QUOTA_TONE_TEXT_COLORS,
	quotaCountdownColor,
	quotaCountdownTone,
	quotaWindowPeriodSeconds,
	remainingTone,
	roundedRemainingPercent,
} from "./QuotaDisplayLogic";

describe("quota display logic", () => {
	it("把 0.21% 的浮点余量显示并标记为耗尽", () => {
		expect(roundedRemainingPercent(0.21)).toBe(0);
		expect(roundedRemainingPercent(0.1)).toBe(0);
		expect(isRemainingExhausted(0.21)).toBe(true);
		expect(remainingTone(0.21)).toBe("danger");
	});

	it("不足 1% 但取整后仍有 1% 时不标记为耗尽", () => {
		expect(roundedRemainingPercent(0.6)).toBe(1);
		expect(isRemainingExhausted(0.6)).toBe(false);
	});

	it("保留原有的低额度、警戒和正常颜色档位", () => {
		expect(remainingTone(5)).toBe("danger");
		expect(remainingTone(20)).toBe("warning");
		expect(remainingTone(50)).toBe("ok");
		expect(remainingTone(null)).toBe("ok");
		expect(QUOTA_TONE_COLORS.danger).toBe("#ff4d4f");
	});

	describe("quota reset countdown", () => {
		const now = Date.parse("2026-11-18T12:00:00Z");

		it("formats the reset time relative to now instead of an absolute timestamp", () => {
			expect(formatResetCountdown("2026-11-22T00:00:00Z", now)).toBe("in 3 days 12 hours");
			expect(formatResetCountdown("2026-11-18T12:43:00Z", now)).toBe("in 43 minutes");
			expect(formatResetCountdown("2026-11-18T12:01:00Z", now)).toBe("in 1 minute");
			expect(formatResetCountdown("2026-11-18T13:05:00Z", now)).toBe("in 1 hour 5 minutes");
			expect(formatResetCountdown("2026-11-19T12:00:00Z", now)).toBe("in 1 day");
		});

		it("rounds up to the next minute and handles unit boundaries", () => {
			expect(formatResetCountdown("2026-11-18T12:00:45Z", now)).toBe("in less than a minute");
			expect(formatResetCountdown("2026-11-18T12:42:01Z", now)).toBe("in 43 minutes");
			expect(formatResetCountdown("2026-11-18T12:59:59Z", now)).toBe("in 1 hour");
			expect(formatResetCountdown("2026-11-18T13:00:00Z", now)).toBe("in 1 hour");
			expect(formatResetCountdown("2026-11-19T13:00:00Z", now)).toBe("in 1 day 1 hour");
		});

		it("marks elapsed and invalid reset times separately from future windows", () => {
			expect(formatResetCountdown("2026-11-18T11:59:00Z", now)).toBe("now");
			expect(formatResetCountdown(null, now)).toBeNull();
			expect(formatResetCountdown("not-a-date", now)).toBeNull();
		});
	});

	describe("short quota reset countdown", () => {
		const now = Date.parse("2026-11-18T12:00:00Z");

		it("keeps the same boundaries as the long form but abbreviates units", () => {
			expect(formatShortResetCountdown("2026-11-22T00:00:00Z", now)).toBe("in 3d 12h");
			expect(formatShortResetCountdown("2026-11-18T13:05:00Z", now)).toBe("in 1h 5m");
			expect(formatShortResetCountdown("2026-11-18T12:43:00Z", now)).toBe("in 43m");
			expect(formatShortResetCountdown("2026-11-19T12:00:00Z", now)).toBe("in 1d");
			expect(formatShortResetCountdown("2026-11-18T12:00:45Z", now)).toBe("in <1m");
		});

		it("marks elapsed and invalid reset times separately from future windows", () => {
			expect(formatShortResetCountdown("2026-11-18T11:59:00Z", now)).toBe("now");
			expect(formatShortResetCountdown(null, now)).toBeNull();
			expect(formatShortResetCountdown("not-a-date", now)).toBeNull();
		});
	});

	describe("quota countdown tone", () => {
		const hour = 3_600_000;
		const now = Date.parse("2026-11-18T12:00:00Z");

		it("从常见窗口名推断完整周期", () => {
			expect(quotaWindowPeriodSeconds("MiniMax · 5-hour")).toBe(5 * 3_600);
			expect(quotaWindowPeriodSeconds("Codex · 7 天 Opus")).toBe(7 * 86_400);
			expect(quotaWindowPeriodSeconds("5h")).toBe(5 * 3_600);
			expect(quotaWindowPeriodSeconds("周")).toBe(7 * 86_400);
			expect(quotaWindowPeriodSeconds("月度")).toBe(30 * 86_400);
			expect(quotaWindowPeriodSeconds("weekly")).toBe(7 * 86_400);
			expect(quotaWindowPeriodSeconds("主要窗口")).toBeNull();
		});

		it("纯时间兜底按剩余比例给红黄绿，只有最后 10% 才变绿", () => {
			const period = 5 * 3_600;
			expect(quotaCountdownTone(new Date(now + 4 * hour).toISOString(), period, now)).toBe("danger");
			expect(quotaCountdownTone(new Date(now + 3 * hour).toISOString(), period, now)).toBe("warning");
			expect(quotaCountdownTone(new Date(now + 2 * hour).toISOString(), period, now)).toBe("warning");
			expect(quotaCountdownTone(new Date(now + 1 * hour).toISOString(), period, now)).toBe("warning");
			expect(quotaCountdownTone(new Date(now + 30 * 60_000).toISOString(), period, now)).toBe("ok");
			expect(quotaCountdownTone(new Date(now + 20 * 60_000).toISOString(), period, now)).toBe("ok");
			expect(quotaCountdownTone(new Date(now).toISOString(), period, now)).toBe("ok");
		});

		it("周期未知或重置时间非法时不着色", () => {
			expect(quotaCountdownTone(new Date(now + hour).toISOString(), null, now)).toBeNull();
			expect(quotaCountdownTone("not-a-date", 5 * 3_600, now)).toBeNull();
			expect(quotaCountdownTone(null, 5 * 3_600, now)).toBeNull();
		});
	});

	describe("quota countdown color", () => {
		const period = 5 * 3_600;
		const now = Date.parse("2026-11-18T12:00:00Z");
		const at = (hoursLeft: number, remainingPercent: number | null) =>
			quotaCountdownColor(new Date(now + hoursLeft * 3_600_000).toISOString(), period, remainingPercent, now);

		it("未耗尽时按消耗差上色：不超前为绿，轻微超前渐黄，严重超前渐深红", () => {
			// 5 小时周期，剩 4 小时 = 已过 20%；剩余额度 80% = 已用 20%，刚好同速。
			expect(at(4, 80)).toBe(QUOTA_TONE_TEXT_COLORS.ok);
			expect(at(4, 70)).toBe(QUOTA_TONE_TEXT_COLORS.warning);
			expect(at(4, 75)).toBe(QUOTA_TONE_TEXT_COLORS.warning);
			expect(at(4, 65)).toBe(QUOTA_TONE_TEXT_COLORS.warning);
			expect(at(4, 60)).not.toBe(QUOTA_TONE_TEXT_COLORS.warning);
			expect(at(4, 55)).not.toBe("#8b0d18");
			expect(at(4, 50)).toBe("#8b0d18");
			expect(at(4, 40)).toBe("#8b0d18");
		});

		it("截图中的高余额窗口不会因为离重置远就一律变红", () => {
			const fiveHour = quotaCountdownColor(new Date(now + (4 + 28 / 60) * 3_600_000).toISOString(), 5 * 3_600, 98, now);
			expect(fiveHour).toBe(QUOTA_TONE_TEXT_COLORS.ok);

			const weekly = quotaCountdownColor(new Date(now + (6 * 24 + 13) * 3_600_000).toISOString(), 7 * 86_400, 87, now);
			expect(weekly).toBe(QUOTA_TONE_TEXT_COLORS.warning);
		});

		it("已耗尽时跳过消耗差，仍按距离重置的时间取色", () => {
			expect(at(4, 0)).toBe(QUOTA_TONE_TEXT_COLORS.danger);
			expect(at(2, 0)).toBe(QUOTA_TONE_TEXT_COLORS.warning);
			expect(at(0.5, 0)).toBe(QUOTA_TONE_TEXT_COLORS.ok);
			expect(at(0.25, 0)).toBe(QUOTA_TONE_TEXT_COLORS.ok);
			expect(at(0.25, 0.21)).toBe(QUOTA_TONE_TEXT_COLORS.ok);
		});

		it("额度或周期未知时保持中性，不猜测颜色", () => {
			expect(at(2, null)).toBeNull();
			expect(quotaCountdownColor(new Date(now + 3_600_000).toISOString(), null, 50, now)).toBeNull();
			expect(quotaCountdownColor("not-a-date", period, 50, now)).toBeNull();
			expect(quotaCountdownColor(null, period, 50, now)).toBeNull();
		});
	});
});

describe("quota countdown localization", () => {
	it("keeps the same time semantics in Chinese and uses localized templates for compact and full forms", async () => {
		const { setLocale } = await import("@/features/platform/i18n/Locale");
		const now = Date.parse("2026-11-18T12:00:00Z");
		setLocale("zh-CN");
		try {
			expect(formatResetCountdown("2026-11-22T00:00:00Z", now)).toBe("3 天 12 小时后");
			expect(formatResetCountdown("2026-11-18T12:01:00Z", now)).toBe("1 分钟后");
			expect(formatResetCountdown("2026-11-18T13:05:00Z", now)).toBe("1 小时 5 分钟后");
			expect(formatResetCountdown("2026-11-18T11:59:00Z", now)).toBe("现在");
			expect(formatShortResetCountdown("2026-11-22T00:00:00Z", now)).toBe("3 天 12 小时后");
			expect(formatShortResetCountdown("2026-11-18T13:05:00Z", now)).toBe("1 小时 5 分钟后");
			expect(formatShortResetCountdown("2026-11-18T12:00:45Z", now)).toBe("不到 1 分钟后");
		} finally {
			setLocale("en-US");
		}
	});
});
