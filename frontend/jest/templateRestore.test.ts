import { normalizePage } from '../src/components/designer/canvas/templateRestore';

describe('template restore normalization', () => {
  it('keeps Fabric text objects valid when the saved textbox was intentionally blank', () => {
    const page = normalizePage({
      objects: [
        { type: 'Textbox', text: null, fontFamily: null },
        { type: 'Group', objects: [{ type: 'IText', text: null }] },
      ],
    });

    expect(page.objects[0]).toMatchObject({ text: '', fontFamily: 'Arial' });
    expect(page.objects[1].objects[0]).toMatchObject({ text: '', fontFamily: 'Arial' });
  });
});
