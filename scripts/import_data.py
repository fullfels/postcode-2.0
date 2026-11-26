#!/usr/bin/env python3
"""Build the browser catalogs from the three source files, without modifying them."""

import argparse
from collections import Counter, defaultdict
from hashlib import sha256
import json
from pathlib import Path
import re
import unicodedata
from xml.etree import ElementTree
from zipfile import ZipFile

from openpyxl import load_workbook


def clean(value):
    return ' '.join(unicodedata.normalize('NFC', str(value)).split()) if value is not None else ''


def key(value):
    return clean(value).casefold().replace('ё', 'е')


def codes(pairs):
    return {key(name): code for name, code in pairs}


KIND_ALIASES = codes([
    ('Письмо 1 класса', 'Письмо 1-го класса'),
    ('Бандероль 1 класса', 'Бандероль 1-го класса'),
    ('ВГПО 1 кл', 'ВГПО 1-го класса'),
    ('ОВПО-письмо', 'ОВПО – письмо'),
    ('ОВПО-карточка', 'ОВПО – карточка'),
    ('Пакет ДМ-возврат', 'Пакет ДМ - возврат'),
])
KIND_CODES = codes([
    ('Письмо', 'letter'), ('Письмо 1-го класса', 'letter_1class'),
    ('Бандероль', 'banderol'), ('Посылка', 'parcel'),
    ('Отправление EMS', 'ems'), ('Курьер онлайн', 'courier_online'),
])
CATEGORIES = codes([
    ('Простое', 'simple'), ('Заказное', 'registered'),
    ('С объявленной ценностью', 'declared_value'), ('Обыкновенное', 'ordinary'),
    ('С объявленной ценностью и наложенным платежом', 'cash_on_delivery'),
    ('Комбинированное обыкновенное', 'combined_ordinary'),
    ('Комбинированное с объявленной ценностью', 'combined_declared_value'),
    ('Комбинированное с объявленной ценностью и обязательным платежом', 'combined_required_payment'),
    ('С обязательным платежом', 'required_payment'),
    ('С объявленной ценностью и обязательным платежом', 'declared_required_payment'),
    ('Не определена', 'undefined'),
])
TRANSPORT = codes([
    ('Наземный', 'ground'), ('Авиа', 'air'), ('Комбинированный', 'combined'),
    ('Системой ускоренной почты', 'express'), ('Электронный', 'electronic'), ('Стандарт', 'standard'),
])
RANKS = codes([
    ('Без разряда', 'none'), ('Административное', 'administrative'),
    ('Межоператорское', 'interoperator'), ('Межоператорское Административное', 'interoperator_administrative'),
    ('Межоператорское Судебное', 'interoperator_judicial'), ('Правительственное', 'government'),
    ('Президентское', 'presidential'), ('Служебное', 'service'), ('Судебное', 'judicial'), ('Воинское', 'military'),
])
ORIGINS = codes([('Приём', 'accepted'), ('Возврат', 'return'), ('Досылка почты', 'redirect')])
CLASSIFICATIONS = codes([('Внутренняя', 'domestic'), ('Международная', 'international')])
SPI_FORMATS = {'IN+12': r'IN[0-9]{12}', '2L+10+2L': r'[A-Z]{2}[0-9]{10}[A-Z]{2}'}

REGISTRY = {
    'spi': 'Штриховой идентификатор отправления', 'kind': 'Вид отправления',
    'weightG': 'Вес, г', 'abbreviation': 'Сокращенное наименование',
    'category': 'Категория отправления', 'transport': 'Способ пересылки',
    'origin': 'Признак происхождения',
}
PLAN = {
    'office': 'ОПС (из)', 'classification': 'Классификация отправления',
    'kind': 'Вид отправлений', 'category': 'Категории отправлений',
    'rank': 'Разряд отправления', 'transport': 'Способ пересылки отправления',
    'countries': 'Коды стран назначения МО', 'indices': 'Диапазон индексов назначения',
    'containerDirection': 'Направление ёмкости', 'manifestDirection': 'Направление накладных',
}
CONTROLS = {
    4781: ('101760', '101761', '108970'), 4774: ('140000', '108980', '108970'),
    880: ('420000', '140984', '108970'), 2680: ('420000', '130211', '130211'),
    2709: ('420000', '108979', '108979'),
}
CONTROL_SPI = ('IN261116000001', 'IN261116000004', 'IN261116000219')
NS = {'w': 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'}


def source(path, prefix):
    digest = sha256(path.read_bytes()).hexdigest()
    return {'file': clean(path.name), 'sha256': digest, 'version': f'{prefix}-v1-{digest[:12]}'}


def table_rows(path, columns, report):
    workbook = load_workbook(path, read_only=True, data_only=True)
    try:
        if len(workbook.sheetnames) != 1:
            raise ValueError(f'Ожидался один лист в {path.name}, получено: {workbook.sheetnames}')
        sheet = workbook.active
        report['sheet'] = sheet.title
        rows = iter(sheet.values)
        headers = [key(cell) for cell in next(rows, ())]
        indices = {}
        for field, name in columns.items():
            if headers.count(key(name)) != 1:
                raise ValueError(f'{sheet.title}: ожидается один заголовок «{name}»')
            indices[field] = headers.index(key(name))
        for row_number, row in enumerate(rows, 2):
            if any(clean(cell) for cell in row):
                yield row_number, {field: row[index] for field, index in indices.items()}
    finally:
        workbook.close()


def get_code(value, mapping, field):
    code = mapping.get(key(value))
    if code is None:
        raise ValueError(f'{field}: неизвестное значение {clean(value)!r}')
    return code


def numeric_code(value, length, field):
    normalized = clean(value)
    if not re.fullmatch(rf'[0-9]{{{length}}}', normalized):
        raise ValueError(f'{field}: ожидается код из {length} цифр, получено {normalized!r}')
    return normalized


def kind_info(value, groups, missing_groups, row):
    name = KIND_ALIASES.get(key(value), clean(value))
    if not name:
        raise ValueError('kind: пустой вид отправления')
    canonical = key(name)
    group = groups.get(canonical)
    if group is None:
        missing_groups[name].append(row)
    return KIND_CODES.get(canonical, canonical), group


def blank_report():
    return {'inputRows': 0, 'errors': [], 'warnings': [], 'duplicates': [], 'conflicts': []}


def read_registry(path, groups):
    report = blank_report()
    records = []
    by_spi = defaultdict(list)
    missing_groups = defaultdict(list)
    formats = Counter()
    for number, fields in table_rows(path, REGISTRY, report):
        report['inputRows'] += 1
        try:
            spi = clean(fields['spi']).upper()
            spi_format = next((name for name, pattern in SPI_FORMATS.items() if re.fullmatch(pattern, spi)), None)
            if spi_format is None:
                raise ValueError(f'spi: неподдерживаемый формат {spi!r}')
            weight = fields['weightG']
            if type(weight) not in (int, float) or weight < 0 or int(weight) != weight:
                raise ValueError(f'weightG: ожидаются целые неотрицательные граммы, получено {weight!r}')
            kind, group = kind_info(fields['kind'], groups, missing_groups, number)
            record = {
                'spi': spi, 'kind': kind, 'kindLabel': clean(fields['kind']), 'group': group,
                'weightG': int(weight), 'abbreviation': clean(fields['abbreviation']),
                'category': get_code(fields['category'], CATEGORIES, 'category'),
                'transport': get_code(fields['transport'], TRANSPORT, 'transport'),
                'origin': get_code(fields['origin'], ORIGINS, 'origin'), 'sourceRow': number,
            }
            if weight == 0:
                report['warnings'].append({'sourceRow': number, 'code': 'zero_weight', 'spi': spi})
            by_spi[spi].append(record)
            formats[spi_format] += 1
        except ValueError as error:
            report['errors'].append({'sourceRow': number, 'message': str(error)})
    for spi, entries in by_spi.items():
        if len(entries) == 1:
            records.append(entries[0])
            continue
        rows = [entry['sourceRow'] for entry in entries]
        comparable = [{k: v for k, v in entry.items() if k not in ('sourceRow', 'kindLabel')} for entry in entries]
        if all(entry == comparable[0] for entry in comparable):
            report['duplicates'].append({'spi': spi, 'sourceRows': rows})
            records.append(entries[0])
        else:
            report['conflicts'].append({'spi': spi, 'sourceRows': rows, 'records': entries})
    report.update(uniqueSpi=len(by_spi), publishedRows=len(records), spiFormats=dict(formats),
                  kindsWithoutGroup=dict(missing_groups))
    report['controls'] = [record for record in records if record['spi'] in CONTROL_SPI]
    return records, report


def split_indices(value):
    singles, ranges = set(), set()
    for item in clean(value).split(','):
        interval = item.strip().split('..')
        if len(interval) not in (1, 2):
            raise ValueError(f'indices: неверный интервал {item!r}')
        bounds = tuple(numeric_code(x, 6, 'indices') for x in interval)
        if len(bounds) == 1:
            singles.add(bounds[0])
        elif bounds[0] <= bounds[1]:
            ranges.add(bounds)
        else:
            raise ValueError(f'indices: начало позже конца {item!r}')
    return tuple(sorted(singles)), tuple(sorted(ranges))


def contains(index_set, index):
    singles, ranges = index_set
    return index in singles or any(start <= index <= end for start, end in ranges)


def read_plan(path, groups):
    rules, index_sets = [], {}
    report = blank_report()
    duplicate_rows = defaultdict(list)
    missing_groups = defaultdict(list)
    for number, fields in table_rows(path, PLAN, report):
        report['inputRows'] += 1
        try:
            office = numeric_code(fields['office'], 6, 'office')
            if office != '114000':
                raise ValueError(f'office: ожидался ОПС 114000, получен {office}')
            kind, _ = kind_info(fields['kind'], groups, missing_groups, number)
            classification = get_code(fields['classification'], CLASSIFICATIONS, 'classification')
            country_cell = clean(fields['countries'])
            countries = sorted({part.strip() for part in country_cell.split(',')}) if country_cell else []
            if any(not re.fullmatch(r'[0-9]{2,3}', code) for code in countries):
                raise ValueError(f'countries: неверный список {country_cell!r}')
            short = [code for code in countries if len(code) != 3]
            if short:
                report['warnings'].append({'sourceRow': number, 'code': 'short_country_code', 'values': short})
            indices = split_indices(fields['indices'])
            rule = {
                'office': office, 'classification': classification, 'kind': kind,
                'category': get_code(fields['category'], CATEGORIES, 'category'),
                'rank': get_code(fields['rank'], RANKS, 'rank'),
                'transport': get_code(fields['transport'], TRANSPORT, 'transport'),
                'countries': countries if countries or classification == 'domestic' else None,
                'indexSet': index_sets.setdefault(indices, len(index_sets)),
                'containerDirection': numeric_code(fields['containerDirection'], 6, 'containerDirection'),
                'manifestDirection': numeric_code(fields['manifestDirection'], 6, 'manifestDirection'),
            }
            duplicate_rows[json.dumps(rule, sort_keys=True)].append(number)
            rules.append({**rule, 'sourceRow': number})
        except ValueError as error:
            report['errors'].append({'sourceRow': number, 'message': str(error)})
    report['duplicates'] = [rows for rows in duplicate_rows.values() if len(rows) > 1]
    report['kindsWithoutGroup'] = dict(missing_groups)
    index_list = list(index_sets)
    international = [rule for rule in rules if rule['classification'] == 'international']
    report.update(publishedRows=len(rules), uniqueIndexSets=len(index_list),
                  internationalRows=len(international),
                  internationalWithCountries=sum(rule['countries'] is not None for rule in international),
                  internationalUnknownCountries=sum(rule['countries'] is None for rule in international),
                  internationalWithIndices=len(international))
    by_row = {rule['sourceRow']: rule for rule in rules}
    report['controls'] = []
    for row, (index, container, manifest) in CONTROLS.items():
        rule = by_row.get(row)
        matched = bool(rule and contains(index_list[rule['indexSet']], index))
        report['controls'].append({
            'sourceRow': row, 'index': index, 'matchesIndex': matched,
            'expectedPair': [container, manifest],
            'actualPair': [rule['containerDirection'], rule['manifestDirection']] if rule else None,
        })
    return rules, [{'singles': singles, 'ranges': ranges} for singles, ranges in index_list], report


def dictionary(path):
    with ZipFile(path) as docx:
        root = ElementTree.fromstring(docx.read('word/document.xml'))
    tables = []
    for table in root.findall('.//w:tbl', NS):
        tables.append([
            [clean(' '.join(''.join(t.text or '' for t in p.findall('.//w:t', NS))
                            for p in cell.findall('./w:p', NS)))
             for cell in row.findall('./w:tc', NS)]
            for row in table.findall('./w:tr', NS)
        ])
    group_names = {'ПК': 'PC', 'ПО': 'PO', 'EMS': 'EMS'}
    if tables[0][1] != ['Вид', 'Группа видов отправлений']:
        raise ValueError('Справочник: изменилась таблица групп')
    groups = {key(name): group_names[group] for name, group in tables[0][2:]}
    kinds = [{'name': name, 'kind': KIND_CODES.get(key(name), key(name)), 'group': group_names[group], 'sourceRow': row}
             for row, (name, group) in enumerate(tables[0][2:], 3)]
    models = {}
    for model, container_type, label, row, limit_row, group_row, allowed_groups, scope in [
        ('box_standard', 'box', 'Стандартный', 14, 14, 8, ['PC', 'PO', 'EMS'], None),
        ('tray_standard', 'tray', 'Стандартный', 11, 10, 7, ['PC', 'PO', 'EMS'], None),
        ('bag_standard_10kg', 'bag', 'Стандартный', 9, 7, 6, ['PC', 'PO'], 'withoutSpecialInternational'),
        ('bag_standard_32kg', 'bag', 'Стандартный', 9, 7, 6, ['PC', 'PO', 'EMS'], 'withSpecialInternationalOrEms'),
        ('kps5_large', 'kps5', 'Большой (КПС-5)', 3, 3, 4, ['PC', 'PO', 'EMS'], None),
    ]:
        model_row = tables[2][row - 1]
        if model_row[1] != label or tables[1][group_row - 1][2:] != ['+', '+', '+']:
            raise ValueError(f'Справочник: изменилась модель или совместимость {model}')
        limit_text = tables[2][limit_row - 1][3]
        if scope:
            limits = re.findall(r'- ([0-9]+)', limit_text)
            if len(limits) != 3 or limits[1] != limits[2]:
                raise ValueError(f'Справочник: неожиданное правило мешка {limit_text!r}')
            limit = limits[0 if scope == 'withoutSpecialInternational' else 1]
        else:
            limit = limit_text
        models[model] = {
            'name': label, 'containerType': container_type, 'emptyTareG': int(model_row[2]),
            'maxGrossG': int(limit), 'groups': allowed_groups, 'restriction': scope,
            'modelRow': row, 'limitRow': limit_row, 'compatibilityRow': group_row,
        }
    return groups, {
        'source': source(path, 'tare'), 'shipmentKinds': kinds, 'models': models,
        'demoContentsTypeByGroup': {'PC': 'registered', 'PO': 'registered', 'EMS': 'ems'},
        'sealRequirement': 'unconfirmed', 'tareNumberRequirement': 'unconfirmed',
        'mixingWeightClasses': 'unconfirmed',
    }


def write_json(path, value, readable=False):
    text = json.dumps(value, ensure_ascii=False, indent=2 if readable else None,
                      separators=None if readable else (',', ':'))
    tmp = path.with_suffix('.tmp')
    tmp.write_text(text + '\n', encoding='utf-8')
    tmp.replace(path)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--shipments', type=Path, required=True)
    parser.add_argument('--plan', type=Path, required=True)
    parser.add_argument('--dictionary', type=Path, required=True)
    parser.add_argument('--out', type=Path, default=Path(__file__).resolve().parents[1] / 'public/data')
    args = parser.parse_args()
    groups, tare = dictionary(args.dictionary)
    records, registry_report = read_registry(args.shipments, groups)
    rules, index_sets, plan_report = read_plan(args.plan, groups)
    registry_source = {**source(args.shipments, 'registry'), 'sheet': registry_report['sheet']}
    plan_source = {**source(args.plan, 'plan-114000'), 'sheet': plan_report['sheet']}
    report = {
        'registry': {'source': registry_source, **registry_report},
        'plan': {'source': plan_source, **plan_report},
        'dictionary': tare['source'],
    }
    args.out.mkdir(parents=True, exist_ok=True)
    write_json(args.out / 'registry.json', {'source': registry_source, 'records': records})
    write_json(args.out / 'plan.json', {'source': plan_source, 'rules': rules, 'indexSets': index_sets})
    write_json(args.out / 'tare.json', tare, readable=True)
    write_json(args.out / 'import-report.json', report, readable=True)
    print(f"База: {len(records)}/{registry_report['inputRows']}, план: {len(rules)}/{plan_report['inputRows']}")
    for name, result in [('База', registry_report), ('План', plan_report)]:
        print(f"{name}: ошибки {len(result['errors'])}, дубли {len(result['duplicates'])}, "
              f"конфликты {len(result['conflicts'])}, предупреждения {len(result['warnings'])}")
    controls = plan_report['controls']
    valid = (
        len(records) == 11422 and registry_report['spiFormats'] == {'IN+12': 11179, '2L+10+2L': 243}
        and len(registry_report['controls']) == len(CONTROL_SPI) and len(rules) == 8711
        and all(control['matchesIndex'] and control['expectedPair'] == control['actualPair'] for control in controls)
        and not registry_report['errors'] and not registry_report['conflicts'] and not plan_report['errors']
    )
    if not valid:
        raise SystemExit('Контрольные проверки импорта не пройдены. См. import-report.json')


if __name__ == '__main__':
    main()
