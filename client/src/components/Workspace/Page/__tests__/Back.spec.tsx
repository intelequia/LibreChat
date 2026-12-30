import { useAtomValue } from 'jotai';
import userEvent from '@testing-library/user-event';
import { act, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { leaveGuardAtom } from '../guard';
import Back from '../Back';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

jest.mock('~/components/Workspace/presentation', () => ({
  WorkspaceSearch: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

let guard: ((go: () => void) => void) | null = null;
function ReadGuard() {
  guard = useAtomValue(leaveGuardAtom);
  return null;
}

function mount(unsaved: boolean) {
  const onLeave = jest.fn();
  const onSaveAndLeave = jest.fn();
  render(
    <>
      <Back
        parent="Schedules"
        backLabel="Back to schedules"
        name="Digest"
        unsaved={unsaved}
        onLeave={onLeave}
        onSaveAndLeave={onSaveAndLeave}
      />
      <ReadGuard />
    </>,
  );
  return { onLeave, onSaveAndLeave };
}

describe('Back leave guard', () => {
  beforeEach(() => {
    guard = null;
  });

  it('registers nothing while there is nothing to lose', () => {
    mount(false);
    expect(guard).toBeNull();
  });

  it('asks before a move from outside the editor, and makes that move on discard', async () => {
    const { onLeave } = mount(true);
    const go = jest.fn();
    act(() => guard?.(go));
    await userEvent.click(
      await screen.findByRole('button', { name: 'com_agents_editor_leave_discard' }),
    );
    expect(go).toHaveBeenCalledTimes(1);
    expect(onLeave).not.toHaveBeenCalled();
  });

  it('saves first and hands the outside move to the save', async () => {
    const { onSaveAndLeave } = mount(true);
    const go = jest.fn();
    act(() => guard?.(go));
    await userEvent.click(
      await screen.findByRole('button', { name: 'com_agents_editor_leave_save' }),
    );
    expect(onSaveAndLeave).toHaveBeenCalledWith(go);
  });

  it('lays out all leave actions so long labels fit inside the dialog', async () => {
    mount(true);
    act(() => guard?.(() => undefined));

    const save = await screen.findByRole('button', { name: 'com_agents_editor_leave_save' });
    const actions = save.parentElement;

    expect(actions).toHaveClass('grid-cols-1', 'sm:grid-cols-2');
    expect(screen.getByRole('button', { name: 'com_agents_editor_leave_discard' })).toHaveClass(
      'w-full',
    );
    expect(screen.getByRole('button', { name: 'com_agents_editor_leave_keep' })).toHaveClass(
      'w-full',
    );
    expect(save).toHaveClass('sm:col-span-2', 'sm:justify-self-end');
  });

  it('leaves for the list from its own button', async () => {
    const { onLeave } = mount(true);
    await userEvent.click(screen.getByRole('button', { name: 'Back to schedules' }));
    await userEvent.click(
      await screen.findByRole('button', { name: 'com_agents_editor_leave_discard' }),
    );
    expect(onLeave).toHaveBeenCalledTimes(1);
  });
});

describe('Back history guard', () => {
  function routerAt(unsaved: boolean) {
    return createMemoryRouter(
      [
        { path: '/', element: <p aria-label="list" /> },
        {
          path: '/edit',
          element: (
            <Back
              parent="Schedules"
              backLabel="Back to schedules"
              name="Digest"
              unsaved={unsaved}
              onLeave={jest.fn()}
              onSaveAndLeave={jest.fn()}
            />
          ),
        },
      ],
      { initialEntries: ['/', '/edit'], initialIndex: 1 },
    );
  }

  it('asks before browser Back leaves unsaved edits, and goes once discarded', async () => {
    const router = routerAt(true);
    render(<RouterProvider router={router} />);
    await act(async () => {
      await router.navigate(-1);
    });
    expect(router.state.location.pathname).toBe('/edit');
    await userEvent.click(
      await screen.findByRole('button', { name: 'com_agents_editor_leave_discard' }),
    );
    await waitFor(() => expect(router.state.location.pathname).toBe('/'));
  });

  it('lets browser Back through when nothing is unsaved', async () => {
    const router = routerAt(false);
    render(<RouterProvider router={router} />);
    await act(async () => {
      await router.navigate(-1);
    });
    await waitFor(() => expect(router.state.location.pathname).toBe('/'));
  });
});
