import fs from 'fs';
import path from 'path';

export interface AiSettings {
  /** Copilot model id; undefined means "auto". */
  model?: string;
}

export class SettingsStore {
  constructor(private readonly file: string) {}

  read(): AiSettings {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8')) as AiSettings;
      return typeof data.model === 'string' && data.model ? { model: data.model } : {};
    } catch {
      return {};
    }
  }

  write(settings: AiSettings): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(settings, null, 2), 'utf8');
  }
}
