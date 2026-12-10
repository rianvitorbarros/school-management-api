// src/helpers/brazilianHolidays.js
//
// Feriados nacionais do Brasil calculados localmente (sem depender de API
// externa). Datas no formato 'YYYY-MM-DD'.
//
// `optional: true` = ponto facultativo nacional (Carnaval, Quarta de Cinzas,
// Corpus Christi): não cancela aula sozinho, só aparece como aviso. A escola
// que não tiver aula nesses dias cadastra um evento "Feriado" ou "Recesso".

function pad(value) {
    return String(value).padStart(2, '0');
}

function toKey(year, month, day) {
    return `${year}-${pad(month)}-${pad(day)}`;
}

/** Domingo de Páscoa (algoritmo de Meeus/Jones/Butcher), em UTC. */
function easterSunday(year) {
    const a = year % 19;
    const b = Math.floor(year / 100);
    const c = year % 100;
    const d = Math.floor(b / 4);
    const e = b % 4;
    const f = Math.floor((b + 8) / 25);
    const g = Math.floor((b - f + 1) / 3);
    const h = (19 * a + b - d - g + 15) % 30;
    const i = Math.floor(c / 4);
    const k = c % 4;
    const l = (32 + 2 * e + 2 * i - h - k) % 7;
    const m = Math.floor((a + 11 * h + 22 * l) / 451);
    const month = Math.floor((h + l - 7 * m + 114) / 31);
    const day = ((h + l - 7 * m + 114) % 31) + 1;
    return new Date(Date.UTC(year, month - 1, day));
}

function shiftKey(base, days) {
    const date = new Date(base.getTime() + days * 86400000);
    return toKey(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate());
}

function nationalHolidays(year) {
    const easter = easterSunday(year);
    const holidays = [
        { date: toKey(year, 1, 1), name: 'Confraternização Universal' },
        { date: shiftKey(easter, -48), name: 'Carnaval', optional: true },
        { date: shiftKey(easter, -47), name: 'Carnaval', optional: true },
        { date: shiftKey(easter, -46), name: 'Quarta-feira de Cinzas', optional: true },
        { date: shiftKey(easter, -2), name: 'Sexta-feira Santa' },
        { date: toKey(year, 4, 21), name: 'Tiradentes' },
        { date: toKey(year, 5, 1), name: 'Dia do Trabalho' },
        { date: shiftKey(easter, 60), name: 'Corpus Christi', optional: true },
        { date: toKey(year, 9, 7), name: 'Independência do Brasil' },
        { date: toKey(year, 10, 12), name: 'Nossa Senhora Aparecida' },
        { date: toKey(year, 11, 2), name: 'Finados' },
        { date: toKey(year, 11, 15), name: 'Proclamação da República' },
        { date: toKey(year, 12, 25), name: 'Natal' },
    ];

    // Lei 14.759/2023: feriado nacional a partir de 2024.
    if (year >= 2024) {
        holidays.push({ date: toKey(year, 11, 20), name: 'Dia Nacional de Zumbi e da Consciência Negra' });
    }

    return holidays
        .map((holiday) => ({ optional: false, ...holiday }))
        .sort((left, right) => left.date.localeCompare(right.date));
}

/** Feriados nacionais entre duas datas 'YYYY-MM-DD' (inclusive). */
function nationalHolidaysBetween(startKey, endKey) {
    const startYear = Number(String(startKey).slice(0, 4));
    const endYear = Number(String(endKey).slice(0, 4));
    const result = [];
    for (let year = startYear; year <= endYear; year += 1) {
        result.push(...nationalHolidays(year)
            .filter((holiday) => holiday.date >= startKey && holiday.date <= endKey));
    }
    return result;
}

module.exports = { easterSunday, nationalHolidays, nationalHolidaysBetween };
