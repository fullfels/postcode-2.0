import type { ContainerCandidate } from '../../contracts/PostalService';

export const grams = (weight: number) => new Intl.NumberFormat('ru-RU').format(weight) + ' г';

export function ContainerPicker({ candidates, selected, select, weight, transfer }: {
  candidates: ContainerCandidate[]; selected: string; select(spi: string): void; weight: number; transfer?: boolean;
}) {
  return <>
    <div className="table-scroll"><table className="container-picker">
      <thead><tr><th>Выбор</th><th>ШИ ёмкости</th><th>Направления</th>
        {transfer && <><th>Тара</th><th>Сейчас</th></>}
        <th>После вложения</th>{transfer && <th>Запас</th>}<th>Совместимость</th></tr></thead>
      <tbody>{candidates.map(item => <tr key={item.spi} data-selectable={item.compatible} data-selected={item.spi === selected}
        onClick={item.compatible ? () => select(item.spi) : undefined}>
        <td><input type="radio" name="target" aria-label={'Выбрать ' + item.spi} disabled={!item.compatible}
          checked={item.spi === selected} onClick={event => event.stopPropagation()} onChange={() => select(item.spi)} /></td>
        <td className="mono">{item.spi}</td><td>{item.route.containerDirection} / {item.route.manifestDirection}</td>
        {transfer && <><td>{item.tare}</td><td>{grams(item.grossG)}</td></>}
        <td>{grams(item.grossG + weight)} / {grams(item.limitG)}</td>
        {transfer && <td>{item.limitG - item.grossG - weight < 0
          ? `Превышение ${grams(item.grossG + weight - item.limitG)}`
          : grams(item.limitG - item.grossG - weight)}</td>}
        <td>{item.reason ?? 'Совместима'}</td>
      </tr>)}</tbody>
    </table></div>
    {!candidates.length && <p>Подходящих результатов нет.</p>}
  </>;
}
