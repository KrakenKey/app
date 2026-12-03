import { render, screen } from '@testing-library/react';
import type { ProbeScanResult } from '@krakenkey/shared';
import { KeyExchangeCell, LeafKeyCell, LeafKeyNote } from '../ScanCrypto';
import { LEAF_KEY_NOTE } from '../../../utils/postQuantum';

function result(fields: Partial<ProbeScanResult>): ProbeScanResult {
  return {
    id: 'r1',
    probeId: 'probe-1',
    host: 'example.com',
    port: 443,
    connectionSuccess: true,
    scannedAt: '2026-12-01T00:00:00Z',
    createdAt: '2026-12-01T00:00:00Z',
    ...fields,
  };
}

describe('KeyExchangeCell', () => {
  it('marks a hybrid post-quantum group', () => {
    render(
      <KeyExchangeCell
        result={result({
          keyExchange: 'X25519MLKEM768',
          keyExchangePostQuantum: true,
        })}
      />,
    );
    expect(screen.getByText('X25519MLKEM768')).toBeInTheDocument();
    expect(screen.getByText('PQ hybrid')).toBeInTheDocument();
    expect(screen.queryByText('Classical')).not.toBeInTheDocument();
  });

  it('marks a classical group', () => {
    render(
      <KeyExchangeCell
        result={result({
          keyExchange: 'X25519',
          keyExchangePostQuantum: false,
        })}
      />,
    );
    expect(screen.getByText('X25519')).toBeInTheDocument();
    expect(screen.getByText('Classical')).toBeInTheDocument();
    expect(
      screen.getByText('Does not use post-quantum key exchange.'),
    ).toBeInTheDocument();
  });

  it('shows a dash for results from older probes', () => {
    const { container } = render(<KeyExchangeCell result={result({})} />);
    expect(container).toHaveTextContent('-');
    expect(screen.queryByText('Classical')).not.toBeInTheDocument();
    expect(screen.queryByText('PQ hybrid')).not.toBeInTheDocument();
  });
});

describe('LeafKeyCell', () => {
  it('adds the note to an ECDSA P-256 key', () => {
    render(
      <LeafKeyCell
        result={result({
          certKeyType: 'ECDSA',
          certKeySize: 256,
          certKeyCurve: 'P-256',
        })}
      />,
    );
    expect(screen.getByText('ECDSA P-256')).toHaveAttribute(
      'title',
      LEAF_KEY_NOTE,
    );
  });

  it('adds the note to an Ed25519 key', () => {
    render(
      <LeafKeyCell
        result={result({ certKeyType: 'Ed25519', certKeySize: 256 })}
      />,
    );
    expect(screen.getByText('Ed25519')).toHaveAttribute('title', LEAF_KEY_NOTE);
  });

  it('shows a P-384 key without the note', () => {
    render(
      <LeafKeyCell
        result={result({
          certKeyType: 'ECDSA',
          certKeySize: 384,
          certKeyCurve: 'P-384',
        })}
      />,
    );
    expect(screen.getByText('ECDSA P-384')).not.toHaveAttribute('title');
  });
});

describe('LeafKeyNote', () => {
  it('appears when a result has a P-256 key', () => {
    render(
      <LeafKeyNote
        results={[
          result({ certKeyType: 'RSA', certKeySize: 2048 }),
          result({ id: 'r2', certKeyType: 'ECDSA', certKeySize: 256 }),
        ]}
      />,
    );
    expect(screen.getByText(/consider P-384 or RSA 3072/)).toBeInTheDocument();
  });

  it('stays hidden otherwise', () => {
    const { container } = render(
      <LeafKeyNote
        results={[result({ certKeyType: 'RSA', certKeySize: 3072 })]}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
