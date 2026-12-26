import { describe, expect, it } from 'vitest';
import de from '../locales/de/common.json';
import en from '../locales/en/common.json';
import es from '../locales/es/common.json';
import fr from '../locales/fr/common.json';
import id from '../locales/id/common.json';
import ja from '../locales/ja/common.json';
import ko from '../locales/ko/common.json';
import ptBR from '../locales/pt-BR/common.json';
import ptPT from '../locales/pt-PT/common.json';
import zhCN from '../locales/zh-CN/common.json';
import zhHans from '../locales/zh-Hans-x-lzh/common.json';
import zhHant from '../locales/zh-Hant-x-lzh/common.json';
import zhTW from '../locales/zh-TW/common.json';

describe('group model fallback notice', () => {
  it.each([
    ['de', de, 'Standardmodell', 'Ausführungscomputer', 'diesem Computer'],
    ['en', en, 'default model', 'execution computer', 'this computer'],
    ['es', es, 'modelo predeterminado', 'equipo de ejecución', 'este equipo'],
    ['fr', fr, 'modèle par défaut', 'ordinateur d’exécution', 'cet ordinateur'],
    ['id', id, 'Model default', 'komputer pelaksana', 'komputer ini'],
    ['ja', ja, 'デフォルトモデル', '実行コンピューター', 'このコンピューター'],
    ['ko', ko, '기본 모델', '실행 컴퓨터', '이 컴퓨터'],
    ['pt-BR', ptBR, 'modelo padrão', 'computador de execução', 'este computador'],
    ['pt-PT', ptPT, 'modelo predefinido', 'computador de execução', 'este computador'],
    ['zh-CN', zhCN, '默认模型', '执行电脑', '这台电脑'],
    ['zh-Hans-x-lzh', zhHans, '预设模型', '执行之机', '此机'],
    ['zh-Hant-x-lzh', zhHant, '預設模型', '執行之機', '此機'],
    ['zh-TW', zhTW, '預設模型', '執行電腦', '這台電腦'],
  ] as const)('%s names the default model and the execution computer', (_locale, catalog, model, computer, viewerComputer) => {
    const { modelFallback, modelFallbackUnnamed } = catalog.bots.groupChat.assistant;
    for (const copy of [modelFallback, modelFallbackUnnamed]) {
      expect(copy).toContain(model);
      expect(copy).toContain(computer);
      expect(copy).not.toContain(viewerComputer);
    }
    expect(modelFallback.match(/\{\{[^}]+\}\}/gu)).toEqual(['{{model}}']);
    expect(modelFallbackUnnamed).not.toContain('{{');
  });
});
