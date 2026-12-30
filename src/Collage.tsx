const rows = [
  [{ star: true }, 'THE', { photo: 'soldier' }, 'WORLD', { photo: 'clef' }],
  ['SPINS', { photo: 'star' }, 'AND', { photo: 'mango' }],
  [{ star: true }, 'YOU', { photo: 'button' }, 'MOVE', { photo: 'kitten' }],
  [{ photo: 'fan' }, 'WITH IT', { star: true }],
];

export function Collage() {
  return <div className="collage" role="img" aria-label="The world spins and you move with it">
    <div className="collage-layout" aria-hidden="true">
      {rows.map((row, index) => <div className="collage-row" key={index}>
        {row.map((part, index) => typeof part === 'string'
          ? <span key={index}>{part}</span>
          : part.photo
            ? <img key={index} className={`collage-${part.photo}`} src={`/collage/${part.photo}.png`} alt="" />
            : <span key={index} className="collage-star">★</span>)}
      </div>)}
    </div>
  </div>;
}
