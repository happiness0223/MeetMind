import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
// @ts-expect-error TS6142: Renderer TSX files are JSX-checked by tsconfig.web.json; Vitest runs tests/**/*.test.ts.
import { App } from '../src/renderer/src/App';
// @ts-expect-error TS6142
import { AppProvider } from '../src/renderer/src/context/AppContext';
// @ts-expect-error TS6142
import { SettingsProvider } from '../src/renderer/src/context/SettingsContext';
// @ts-expect-error TS6142
import { HudView } from '../src/renderer/src/components/HudView';
// @ts-expect-error TS6142
import { SettingsModal } from '../src/renderer/src/pages/SettingsModal';
// @ts-expect-error TS6142
import { GeneralPermissionsTab } from '../src/renderer/src/pages/settings/GeneralPermissionsTab';
// @ts-expect-error TS6142
import { ModelsTab } from '../src/renderer/src/pages/settings/ModelsTab';
// @ts-expect-error TS6142
import { AutoRecordingTab } from '../src/renderer/src/pages/settings/AutoRecordingTab';
// @ts-expect-error TS6142
import { TemplatesTab } from '../src/renderer/src/pages/settings/TemplatesTab';
// @ts-expect-error TS6142
import { MeetingHeaderBar } from '../src/renderer/src/components/meetings/MeetingHeaderBar';
// @ts-expect-error TS6142
import { MeetingContextMenu } from '../src/renderer/src/components/meetings/MeetingContextMenu';
// @ts-expect-error TS6142
import { ImportMediaModal } from '../src/renderer/src/components/meetings/ImportMediaModal';
// @ts-expect-error TS6142
import { SetupGuideEmptyState } from '../src/renderer/src/components/meetings/SetupGuideEmptyState';

describe('DSH v3 Redesigned GUI SSR Smoke Tests', () => {
  it('renders unified App desktop shell (collapsible sidebar, no app-rail) without errors', () => {
    const html = renderToStaticMarkup(createElement(App));
    expect(html).toContain('class="app-shell"');
    expect(html).toContain('app-sidebar');
    expect(html).not.toContain('app-rail');
    expect(html).toContain('开始录制');
    expect(html).toContain('导入');
    expect(html).toContain('自动录制');
    expect(html).toContain('设置');
  });

  it('renders the floating HudView cleanly', () => {
    const html = renderToStaticMarkup(createElement(HudView));
    expect(html).toContain('class="hud-shell');
    expect(html).toContain('待机监听');
    expect(html).toContain('音视频');
    expect(html).toContain('仅录音');
  });

  it('renders SettingsModal with all 4 DSH navigation tabs', () => {
    const html = renderToStaticMarkup(
      createElement(
        AppProvider,
        null,
        createElement(SettingsProvider, null, createElement(SettingsModal)),
      ),
    );
    expect(html).toContain('通用与权限');
    expect(html).toContain('模型');
    expect(html).toContain('自动录制');
    expect(html).toContain('纪要模板');
    expect(html).toContain('打开数据目录');
  });

  it('renders every Settings tab cleanly and omits Fallback Chain & offline ASR packs', () => {
    const wrap = (Comp: React.ComponentType) =>
      renderToStaticMarkup(
        createElement(
          AppProvider,
          null,
          createElement(SettingsProvider, null, createElement(Comp)),
        ),
      );

    const genHtml = wrap(GeneralPermissionsTab);
    expect(genHtml).toContain('外观主题');
    expect(genHtml).toContain('开机自动静默启动');
    expect(genHtml).toContain('系统权限');
    expect(genHtml).toContain('打开日志目录');

    const modelsHtml = wrap(ModelsTab);
    expect(modelsHtml).toContain('填入各提供商的 API 密钥即可使用其模型。');
    expect(modelsHtml).toContain('添加模型提供商');
    expect(modelsHtml).toContain('允许自动故障切换');
    expect(modelsHtml).toContain('辅助模型');
    expect(modelsHtml).toContain('语音转写 (ASR)');
    expect(modelsHtml).toContain('本地离线');
    expect(modelsHtml).toContain('云端 API');
    expect(modelsHtml).not.toContain('第三方模型提供商');
    expect(modelsHtml).not.toContain('Fallback Chain');
    expect(modelsHtml).not.toContain('<select');

    const recHtml = wrap(AutoRecordingTab);
    expect(recHtml).toContain('开会时自动录制');
    expect(recHtml).toContain('默认录制模式');
    expect(recHtml).toContain('内置会议应用');

    const tplHtml = wrap(TemplatesTab);
    expect(tplHtml).toContain('纪要模板');
    expect(tplHtml).toContain('新建模板');
  });

  it('renders ultra-airy 2-line MeetingHeaderBar with borderless tabs and no badges', () => {
    const html = renderToStaticMarkup(
      createElement(MeetingHeaderBar, {
        meeting: {
          id: 'mtg-1',
          title: '架构评审例会',
          appBundleId: 'com.tencent.meeting',
          appName: '腾讯会议',
          captureMode: 'video_audio',
          status: 'ready',
          startedAt: 1735430400000,
          endedAt: 1735432200000,
          durationMs: 1_800_000,
          mediaDir: 'mtg-1',
          manifestRelPath: null,
          videoRelPath: 'mtg-1/video.mp4',
          micAudioRelPath: 'mtg-1/mic.wav',
          sysAudioRelPath: 'mtg-1/sys.wav',
          videoPurgedAt: null,
          keepVideoForever: true,
          echoSuppressionEnabled: true,
          asrEngine: 'cloud:siliconflow',
          speakerRevision: 1,
          createdAt: 1735430400000,
          updatedAt: 1735432200000,
        },
        isSelectedRecording: false,
        liveDurationMs: 0,
        hasSummary: true,
        hasVideo: true,
        hasKeyframes: true,
        activeTab: 'summary',
        busyAction: null,
        onOpenDir: () => undefined,
        onDelete: () => undefined,
        onRenameTitle: async () => undefined,
        onExport: () => undefined,
        onToggleKeepVideo: () => undefined,
        onToggleEchoSuppression: () => undefined,
        onPurgeVideo: () => undefined,
        onReprocess: () => undefined,
      }),
    );
    expect(html).toContain('架构评审例会');
    expect(html).toContain('腾讯会议');
    expect(html).toContain('纪要');
    expect(html).toContain('逐字稿');
    expect(html).toContain('画面');
    expect(html).not.toContain('原视频已锁定');
  });

  it('renders clear needs_asr guidance distinguishing LLM readiness from ASR', () => {
    const html = renderToStaticMarkup(
      createElement(SetupGuideEmptyState, {
        variant: 'needs_asr',
        onOpenSettings: () => undefined,
      }),
    );
    expect(html).toContain('纪要模型已就绪，还需配置语音转写 (ASR)');
    expect(html).toContain('SenseVoice');
    expect(html).toContain('配置语音转写');
  });

  it('renders MeetingContextMenu with quick rename, reprocess, export, batch select, and delete', () => {
    const html = renderToStaticMarkup(
      createElement(MeetingContextMenu, {
        menu: {
          meeting: {
            id: 'mtg-ctx-1',
            title: '客户访谈录音',
            appBundleId: 'local.import',
            appName: '本地导入 · 录音',
            captureMode: 'audio_only',
            status: 'ready',
            startedAt: 1735430400000,
            endedAt: 1735431000000,
            durationMs: 600_000,
            mediaDir: 'mtg-ctx-1',
            manifestRelPath: null,
            videoRelPath: null,
            micAudioRelPath: null,
            sysAudioRelPath: 'mtg-ctx-1/sys.wav',
            videoPurgedAt: null,
            keepVideoForever: false,
            echoSuppressionEnabled: false,
            asrEngine: null,
            speakerRevision: 1,
            createdAt: 1735430400000,
            updatedAt: 1735430400000,
          },
          x: 120,
          y: 180,
        },
        isLiveRecording: false,
        busyAction: null,
        onClose: () => undefined,
        onRename: () => undefined,
        onReprocess: () => undefined,
        onExport: () => undefined,
        onOpenDir: () => undefined,
        onPurgeVideo: () => undefined,
        onEnterBatchSelect: () => undefined,
        onDelete: () => undefined,
      }),
    );
    expect(html).toContain('客户访谈录音');
    expect(html).toContain('重命名');
    expect(html).toContain('重新转写整理');
    expect(html).toContain('导出纪要 (.md)');
    expect(html).toContain('在访达中打开');
    expect(html).toContain('批量选择管理…');
    expect(html).toContain('删除会议');
  });

  it('renders ImportMediaModal with dropzone, template selector, and zero native <select>', () => {
    const html = renderToStaticMarkup(
      createElement(
        AppProvider,
        null,
        createElement(ImportMediaModal, {
          open: true,
          templates: [
            {
              id: 'tpl-general',
              slug: 'general_structured',
              name: '通用结构化纪要',
              description: null,
              systemPrompt: 'sys',
              userPromptTemplate: 'usr',
              isBuiltin: true,
              sortOrder: 10,
              createdAt: 0,
              updatedAt: 0,
            },
          ],
          defaultTemplateId: 'tpl-general',
          onClose: () => undefined,
          onImported: () => undefined,
        }),
      ),
    );
    expect(html).toContain('导入会议视频 / 录音');
    expect(html).toContain('纪要模板');
    expect(html).toContain('区分多位发言人');
    expect(html).toContain('导入后立即自动转写并生成纪要');
    expect(html).not.toContain('<select');
  });
});
